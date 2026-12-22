import type { AgentTool } from '@earendil-works/pi-agent-core';
import { validateToolArguments, type ToolCall } from '@earendil-works/pi-ai';
import { CodemodeSandbox, parseCodemodeSource } from '@earendil-works/pi-codemode';
import { Type } from 'typebox';

const parameters = Type.Object({ code: Type.String({ minLength: 1 }) }, { additionalProperties: false });

// One store per worker, never the parent's codemode tool, catalog or session.
export function workerCodemode(tools: AgentTool[], check: () => void, started: () => void): AgentTool<typeof parameters> {
	const store: Record<string, unknown> = Object.create(null);
	return {
		name: 'codemode', label: 'Worker codemode', parameters,
		description: `Run an async JavaScript body in QuickJS. Only ${tools.map(t => 'tools.' + t.name).join(', ')} are available, with the same arguments and permissions as direct calls. Await every call; they run sequentially and resolve to text. Any failure stops the worker. Use text() or return (8000 characters total), store(key, value) and load(key) within this worker only.`,
		async execute(id, { code }, signal) {
			check();
			started();
			const source = parseCodemodeSource(code);
			const denied = new AbortController();
			let queue = Promise.resolve();
			const sandbox = new CodemodeSandbox({
				memoryLimitBytes: 256 * 1024 * 1024,
				tools: tools.map(tool => ({
					name: tool.name, description: tool.description,
					execute(args, context) {
						// Promise.all must not race the read/edit fences or run past a denial.
						const call = queue.then(async () => {
							context.signal.throwIfAborted();
							denied.signal.throwIfAborted();
							check();
							const prepared = tool.prepareArguments ? tool.prepareArguments(args) : args;
							const input = validateToolArguments(tool, {
								type: 'toolCall', id, name: tool.name, arguments: prepared as ToolCall['arguments']
							});
							const result = await tool.execute(id, input, context.signal);
							if (result.isError) throw Error('Worker tool failed');
							check();
							return result.content.map(c => c.type === 'text' ? c.text : '').join('\n');
						});
						// Abort outside the VM: script try/catch cannot suppress a permission failure.
						queue = call.then(() => {}, () => denied.abort());
						return call;
					}
				}))
			});
			try {
				const result = await sandbox.execute(source.code, {
					store, timeoutMs: source.options.timeoutMs,
					signal: signal ? AbortSignal.any([signal, denied.signal]) : denied.signal
				});
				check();
				if (!result.ok || result.calls.some(c => c.status !== 'ok')) throw Error('Worker script failed');
				const items = result.output.map(item => {
					if (item.type !== 'text') throw Error('Worker scripts return text only');
					return item.text;
				});
				if (result.value !== undefined) items.push(typeof result.value === 'string' ? result.value : JSON.stringify(result.value));
				for (const key of result.storeWrites.delete) delete store[key];
				Object.assign(store, result.storeWrites.set);
				const output = items.join('\n');
				const limit = Math.min(8000, (source.options.maxOutputTokens ?? 2000) * 4);
				const text = output.length > limit ? output.slice(0, limit) + '\n[truncated]' : output;
				return { content: [{ type: 'text', text: text || 'Script completed' }], details: {} };
			} finally {
				await sandbox.close();
				// Do not release a workspace while an abandoned call is still using it.
				await queue;
			}
		}
	};
}
