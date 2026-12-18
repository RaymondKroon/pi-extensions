import { lstatSync, realpathSync } from 'node:fs';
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
	const nested = ctx as unknown as Partial<NestedContext>;
	const root = realpathSync(cwd);
	const check = () => {
		const tool = pi.getAllTools().find(t => t.name === 'read');
		if (tool?.sourceInfo?.source !== 'builtin' || !nested.executeTool || !nested.tools?.some(t => t.name === 'read')) {
			throw Error('Delegation requires Pi nested tool permissions and the built-in read tool. Continue directly.');
		}
	};
	check();
	return async (path, offset, signal) => {
		signal.throwIfAborted();
		check();
		const file = localTextFile(root, workspacePath(path));
		if (!Number.isSafeInteger(offset) || offset < 1) throw Error('Invalid read offset');
		const reply = await nested.executeTool!('read', { path: file.absolute, offset, limit: 150 }, { signal });
		signal.throwIfAborted();
		if (reply.isError || localTextFile(root, path).stamp !== file.stamp || reply.result.content.some(c => c.type !== 'text')) {
			throw Error('Worker read denied or file changed');
		}
		const result = reply.result.content.map(c => c.text).join('\n');
		if (result.includes('\0')) throw Error('Expected text file');
		return result.length <= 8000 ? result : result.slice(0, 8000) + '\n[truncated]';
	};
}
