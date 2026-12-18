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

function builtin(pi: Pick<ExtensionAPI, 'getAllTools'>, ctx: ExtensionContext, name: 'read' | 'edit') {
	const nested = ctx as unknown as Partial<NestedContext>;
	const tool = pi.getAllTools().find(t => t.name === name);
	if (tool?.sourceInfo?.source !== 'builtin' || !nested.executeTool || !nested.tools?.some(t => t.name === name)) {
		throw Error(`Delegation requires Pi nested tool permissions and the built-in ${name} tool. Continue directly.`);
	}
	return nested as NestedContext;
}

/** Execute the real edit, not a permission probe followed by a Git write. */
export async function permissionEdit(pi: ExtensionAPI, ctx: ExtensionContext, id: string, cwd: string,
	change: { path: string; before?: string; after: string }, signal: AbortSignal, revalidate: () => void) {
	signal.throwIfAborted();
	if (!change.before || realpathSync(ctx.cwd) !== cwd) throw Error('Unsafe edit target');
	const editor = builtin(pi, ctx, 'edit');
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
			if (input.path !== absolute || !Array.isArray(edits) || edits.length !== 1 || edits[0]?.oldText !== change.before || edits[0]?.newText !== change.after) {
				return { block: true, reason: 'Unreviewed edit' };
			}
			Object.freeze(edits[0]);
			Object.freeze(edits);
			Object.defineProperty(input, 'path', {
				enumerable: true,
				get() {
					if (active && !gate.signal.aborted) {
						try {
							builtin(pi, ctx, 'edit');
							revalidate();
						} catch { gate.abort(); }
					}
					return absolute;
				}
			});
			Object.freeze(input);
		});
		const reply = await editor.executeTool('edit', {
			path: absolute, edits: [{ oldText: change.before, newText: change.after }]
		}, { signal: AbortSignal.any([signal, conflict.signal, gate.signal]) });
		signal.throwIfAborted();
		if (reply.isError || conflict.signal.aborted) throw Error('Host edit denied or failed. Inspect checkout, keep the task open and continue directly.');
	} finally {
		active = false;
		off?.();
		watcher.close();
	}
}

export function workspacePath(path: unknown): string {
	if (typeof path !== 'string' || path.length > 512 || path.split('/').some(part =>
		!part || part.startsWith('.') || part.trim() !== part || /[\x00-\x1f\x7f-\uffff\\:*?"<>|]/.test(part) ||
		/^(?:node_modules|id_(?:rsa|dsa|ecdsa|ed25519)|secrets?|credentials?|auth|tokens?|passwords?)(?:\.|$)|\.(?:pem|key|p12|pfx|db|sqlite|env|kdbx|jpe?g|gif|webp|png|bmp)$/i.test(part))) {
		throw Error('Unsafe workspace path');
	}
	return path;
}

function localTextFile(root: string, path: string) {
	const absolute = join(root, path);
	const stat = lstatSync(absolute);
	if (!stat.isFile() || stat.nlink !== 1 || stat.size > 2_000_000 || realpathSync(absolute) !== absolute || /[^\x20-\x7e]/.test(absolute)) {
		throw Error('Unsafe worker file');
	}
	return { absolute, stamp: [stat.dev, stat.ino, stat.ctimeMs, stat.size].join(':') };
}

export type WorkerRead = (path: string, offset: number, signal: AbortSignal) => Promise<string>;

/** Only the host's built-in read can receive a nested call. Fail closed if its
 * origin or availability changes. Discard errors and nontext results entirely. */
export function permissionReader(pi: Pick<ExtensionAPI, 'getAllTools'>, ctx: ExtensionContext, cwd = ctx.cwd): WorkerRead {
	const root = realpathSync(cwd);
	builtin(pi, ctx, 'read');
	return async (path, offset, signal) => {
		signal.throwIfAborted();
		const nested = builtin(pi, ctx, 'read');
		const file = localTextFile(root, workspacePath(path));
		if (!Number.isSafeInteger(offset) || offset < 1) throw Error('Invalid read offset');
		const reply = await nested.executeTool('read', { path: file.absolute, offset, limit: 150 }, { signal });
		signal.throwIfAborted();
		if (reply.isError || localTextFile(root, path).stamp !== file.stamp || reply.result.content.some(c => c.type !== 'text')) {
			throw Error('Worker read denied or file changed');
		}
		const result = reply.result.content.map(c => c.text).join('\n');
		if (result.includes('\0')) throw Error('Expected text file');
		return result.length <= 8000 ? result : result.slice(0, 8000) + '\n[truncated]';
	};
}
