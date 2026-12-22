import { lstatSync, readFileSync, realpathSync, watch } from 'node:fs';
import { join } from 'node:path';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';

// Pi versions predating nested tools can still load Ralph, but can't safely
// delegate reads. Don't emulate permission hooks by calling tools directly.
type NestedContext = {
	tools: readonly { name: string }[];
	executeTool(name: string, args: unknown, options: { signal: AbortSignal }): Promise<{
		isError: boolean;
		result: { content: { type: string; text?: string }[] };
	}>;
};

type Host = Pick<ExtensionAPI, 'getAllTools' | 'getActiveTools'>;
type HostTool = 'read' | 'edit' | 'write' | 'bash';

export function toolIssue(pi: Host, ctx: ExtensionContext, name: HostTool) {
	const nested = ctx as unknown as Partial<NestedContext>;
	if (!pi.getActiveTools().includes(name) || !pi.getAllTools().find(t => t.name === name)?.sourceInfo?.source ||
		!nested.executeTool || !nested.tools?.some(t => t.name === name)) {
		return `Delegation requires Pi nested tool permissions and an active ${name} tool.`;
	}
}

// Use Pi's active implementation, including replacements, without silently
// switching sources during a nested call.
function bindTool(pi: Host, ctx: ExtensionContext, name: HostTool) {
	const origin = () => JSON.stringify(pi.getAllTools().find(t => t.name === name)?.sourceInfo);
	const source = origin();
	const check = () => {
		const issue = toolIssue(pi, ctx, name);
		if (issue || source !== origin()) throw Error(issue ?? 'Worker tool changed');
		return ctx as unknown as NestedContext;
	};
	check();
	return check;
}

/** Execute the real edit, not a permission probe followed by a Git write. */
export async function permissionEdit(pi: ExtensionAPI, ctx: ExtensionContext, id: string, cwd: string,
	change: { path: string; before?: string; after: string }, signal: AbortSignal, revalidate: () => void,
	privateEdit?: { oldText: string; newText: string }) {
	signal.throwIfAborted();
	if (!change.before || (!privateEdit && realpathSync(ctx.cwd) !== cwd)) throw Error('Unsafe edit target');
	const check = bindTool(pi, ctx, 'edit');
	const editor = check();
	const { oldText, newText } = privateEdit ?? { oldText: change.before, newText: change.after };
	const { absolute, stamp } = localTextFile(cwd, workspacePath(change.path));
	if (!readFileSync(absolute).equals(Buffer.from(change.before))) throw Error('Candidate input changed');
	// A later permission handler may hold the call open for arbitrarily
	// long. Cancel on intervening writes, even if the old text still occurs
	// as a substring. This is a guard, not a filesystem lock.
	const conflict = new AbortController();
	const gate = new AbortController();
	const cancel = () => conflict.abort();
	const watcher = watch(absolute, event => {
		try {
			if (event === 'rename') return cancel();
			if (localTextFile(cwd, change.path).stamp === stamp) return;
			// Node may notify between Pi opening with 'w' and writing.
			// An empty file can't match our nonempty original; the host edit
			// and subsequent exact byte check still have to succeed.
			const content = readFileSync(absolute);
			if (content.length && !content.equals(Buffer.from(change.after))) cancel();
		} catch { cancel(); }
	});
	watcher.on('error', cancel);
	let active = true;
	let off: (() => void) | undefined;
	try {
		// Pi passes the mutable validated input to every permission handler
		// and then to the editor. There is no "last handler" priority. Pin the
		// reviewed arguments and check when the editor actually reads the path,
		// even if a later hook already read it before waiting for approval.
		// Pi checks the nested signal before touching the file. Abort only
		// that call: result observers may also read the path after the write.
		off = pi.on('tool_call', event => {
			if (event.parentToolCallId !== id || event.toolName !== 'edit') return;
			const { input } = event;
			const edits = input.edits;
			if (input.path !== absolute || !Array.isArray(edits) || edits.length !== 1 || edits[0]?.oldText !== oldText || edits[0]?.newText !== newText) {
				return { block: true, reason: 'Unreviewed edit' };
			}
			Object.freeze(edits[0]);
			Object.freeze(edits);
			Object.defineProperty(input, 'path', {
				enumerable: true,
				get() {
					if (active && !gate.signal.aborted) {
						try {
							check();
							revalidate();
						} catch { gate.abort(); }
					}
					return absolute;
				}
			});
			Object.freeze(input);
		});
		const reply = await editor.executeTool('edit', {
			path: absolute, edits: [{ oldText, newText }]
		}, { signal: AbortSignal.any([signal, conflict.signal, gate.signal]) });
		signal.throwIfAborted();
		if (reply.isError || conflict.signal.aborted) throw Error('Host edit denied or failed. Inspect checkout, keep the task open and continue directly.');
	} finally {
		active = false;
		off?.();
		watcher.close();
	}
}

// Pi nested calls have no cwd option. Fail before the command if cd fails.
// This is a starting directory, NOT isolation: only explicitly trusted workers
// may run shell commands. Never background a job past the worker's lifetime.
export async function permissionBash(pi: ExtensionAPI, ctx: ExtensionContext, id: string, cwd: string,
	script: string, timeout: number, signal: AbortSignal, revalidate: () => void) {
	signal.throwIfAborted();
	revalidate();
	const check = bindTool(pi, ctx, 'bash');
	if (realpathSync(cwd) !== cwd || !script.trim() || script.includes('\0')) throw Error('Invalid worker command');
	const command = "cd -- '" + cwd.replaceAll("'", "'\\''") + "' || exit 1\n" + script;
	const off = pi.on('tool_call', event => {
		if (event.parentToolCallId !== id || event.toolName !== 'bash') return;
		if (event.input.command !== command || event.input.timeout !== timeout || ('background' in event.input && event.input.background)) {
			return { block: true, reason: 'Unexpected worker command' };
		}
		check();
		revalidate();
		Object.freeze(event.input);
	});
	try {
		const reply = await check().executeTool('bash', { command, timeout }, { signal });
		signal.throwIfAborted();
		check();
		revalidate();
		if (reply.isError || reply.result.content.some(c => c.type !== 'text')) throw Error('Worker command denied or failed');
		const text = reply.result.content.map(c => c.text).join('\n');
		return text.length > 8000 ? text.slice(0, 8000) + '\n[truncated]' : text;
	} finally { off?.(); }
}

/** Only a new file inside a disposable private worktree can use write. */
export async function permissionCreate(pi: ExtensionAPI, ctx: ExtensionContext, id: string, absolute: string,
	content: string, signal: AbortSignal, revalidate: () => void) {
	const check = bindTool(pi, ctx, 'write');
	const off = pi.on('tool_call', event => {
		if (event.parentToolCallId !== id || event.toolName !== 'write') return;
		if (event.input.path !== absolute || event.input.content !== content) return { block: true, reason: 'Unreviewed write' };
		check();
		revalidate();
		Object.freeze(event.input);
	});
	try {
		signal.throwIfAborted();
		const result = await check().executeTool('write', { path: absolute, content }, { signal });
		if (result.isError) throw Error('Private write denied');
		check();
	} finally { off?.(); }
}

export function workspacePath(path: unknown): string {
	if (typeof path !== 'string' || path.length > 512 || path.split('/').some(part =>
		!part || part.startsWith('.') || part.trim() !== part || /[\x00-\x1f\x7f-\uffff\\:*?"<>|]/.test(part) ||
		/^(?:node_modules|id_(?:rsa|dsa|ecdsa|ed25519)|secrets?|credentials?|auth|tokens?|passwords?)(?:\.|$)|\.(?:pem|key|p12|pfx|db|sqlite|env|kdbx|jpe?g|gif|webp|png|bmp)$/i.test(part))) {
		throw Error('Unsafe workspace path');
	}
	return path;
}

function stampOf(absolute: string): string {
	const stat = lstatSync(absolute);
	if (!stat.isFile() || stat.nlink !== 1 || stat.size > 2_000_000 || realpathSync(absolute) !== absolute || /[^\x20-\x7e]/.test(absolute)) {
		throw Error('Unsafe worker file');
	}
	return [stat.dev, stat.ino, stat.ctimeMs, stat.size].join(':');
}

function localTextFile(root: string, path: string) {
	const absolute = join(root, path);
	return { absolute, stamp: stampOf(absolute) };
}

export const WORKER_PAGE_LINES = 150;
export function workerReadLimit(limit = WORKER_PAGE_LINES) {
	if (!Number.isSafeInteger(limit) || limit < 1) throw Error('Invalid read limit');
	return Math.min(limit, WORKER_PAGE_LINES);
}

export type WorkerRead = (path: string, offset: number, signal: AbortSignal, limit?: number) => Promise<string>;

/** The only nested call the session's reader can receive. Fail closed if its
 * origin, arguments, or availability changes. Discard errors and nontext results. */
export function permissionReader(pi: Host & Pick<ExtensionAPI, 'on'>, ctx: ExtensionContext, id: string, cwd = ctx.cwd,
	skills: readonly string[] = []): WorkerRead & { close(): void } {
	const root = realpathSync(cwd);
	const skillFiles = new Map(skills.map(path => [path, realpathSync(path)]));
	const check = bindTool(pi, ctx, 'read');
	// A later tool_call handler may rewrite event.input or drop the active
	// reader while a nested call is in flight; Pi checks no hooks after a
	// mutation. Only one nested read runs at a time, so the in-flight event
	// is the only candidate: match its reviewed arguments, pin every input
	// property, and re-verify on each host access. Abort only that call.
	const pending: { absolute: string; offset: number; limit: number; stamp: string; gate: AbortController }[] = [];
	let off: (() => void) | undefined;
	let closed = false;
	off = pi.on('tool_call', event => {
		if (closed || event.parentToolCallId !== id || event.toolName !== 'read') return;
		const { path, offset, limit } = event.input;
		const entry = pending.find(e => e.absolute === path && e.offset === offset);
		if (!entry || limit !== entry.limit) return { block: true, reason: 'Unreviewed read' };
		try {
			const guard = () => {
				try {
					check();
					if (stampOf(entry.absolute) !== entry.stamp) throw Error('Denied');
				} catch { entry.gate.abort(); }
			};
			for (const [prop, value] of [['path', entry.absolute], ['offset', entry.offset], ['limit', entry.limit]] as const) {
				Object.defineProperty(event.input, prop, { enumerable: true, get: () => { guard(); return value; } });
			}
			Object.freeze(event.input);
		} catch { return { block: true, reason: 'Unreviewed read' }; }
	});
	let queue: Promise<unknown> = Promise.resolve();
	const read: WorkerRead = async (path, offset, signal, requested) => {
		signal.throwIfAborted();
		const limit = workerReadLimit(requested);
		const nested = check();
		const skill = skillFiles.get(path);
		const file = skill ? { absolute: skill, stamp: stampOf(skill) } : localTextFile(root, workspacePath(path));
		if (!Number.isSafeInteger(offset) || offset < 1) throw Error('Invalid read offset');
		const gate = new AbortController();
		const before = queue;
		const next = (async () => {
			// Serialize nested reads: while one is in flight its event is the
			// only candidate, so the fence never matches a foreign call.
			await before;
			signal.throwIfAborted();
			pending.push({ absolute: file.absolute, offset, limit, stamp: file.stamp, gate });
			try {
				const reply = await nested.executeTool('read', { path: file.absolute, offset, limit }, { signal: AbortSignal.any([signal, gate.signal]) });
				signal.throwIfAborted();
				if (reply.isError || gate.signal.aborted || stampOf(file.absolute) !== file.stamp || reply.result.content.some(c => c.type !== 'text')) {
					throw Error('Worker read denied or file changed');
				}
				// The reader may have been dropped after the file was read; its
				// permission pipeline no longer bounds this content.
				check();
				const result = reply.result.content.map(c => c.text).join('\n');
				if (result.includes('\0')) throw Error('Expected text file');
				return result.length <= 8000 ? result : result.slice(0, 8000) + '\n[truncated]';
			} finally {
				const i = pending.findIndex(e => e.gate === gate);
				if (i >= 0) pending.splice(i, 1);
			}
		})();
		queue = next.catch(() => undefined);
		return next;
	};
	return Object.assign(read, { close: () => { closed = true; off?.(); } });
}
