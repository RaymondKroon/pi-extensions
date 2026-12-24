import { AssistantMessageComponent, getMarkdownTheme, ToolExecutionComponent, UserMessageComponent } from '@earendil-works/pi-coding-agent';
import { Markdown, Spacer, Text, type Component, type TUI } from '@earendil-works/pi-tui';
import type { RalphViewTheme } from './view-kit.ts';
import type { WorkerSession } from './worker-session.ts';
import { workerTerminalText as safe } from './worker-transcripts.ts';

// Native chat components add shell-integration markers. A scrollable overlay
// isn't a new shell prompt or command, so don't forward those markers.
const withoutShellMarkers = (line: string) => line.replace(/\x1b\]133;[ABC]\x07/g, '');

function assignmentInput(text: string) {
	try {
		const json = JSON.stringify(JSON.parse(text), null, 2);
		// Indented Markdown code preserves literal text even when the input contains fences.
		return 'Assignment\n\n' + json.split('\n').map(line => '    ' + line).join('\n');
	} catch { return text; }
}

export function createWorkerTranscript(tui: TUI, theme: RalphViewTheme) {
	let leaf: string | null | undefined;
	let owner: WorkerSession | undefined;
	let blocks: Component[] = [];
	let layout: { width: number; lines: string[] } | undefined;
	const rebuild = (session: WorkerSession) => {
		const components: Component[] = [];
		const toolCalls = new Map<string, ToolExecutionComponent>();
		let firstUser = true;
		const meta = (label: string, text: string) => {
			components.push(new Spacer(1), new Text(theme.fg('dim', `${label}\n${safe(text)}`), 1, 0));
		};
		const tool = (name: string, id: string, args: unknown) => {
			// No custom renderers or tool execution: this is a replay of saved data.
			const component = new ToolExecutionComponent(safe(name), id, args, { showImages: false }, undefined, tui, session.manager.getCwd());
			component.setExpanded(true);
			components.push(component);
			return component;
		};
		for (const entry of session.manager.getBranch()) {
			if (entry.type === 'compaction') meta('Checkpoint', entry.summary);
			if (entry.type !== 'message') continue;
			const message = entry.message;
			if (message.role === 'system') {
				const input = typeof message.content === 'string' ? message.content : message.content.map(part => part.text).join('\n');
				const text = [input, ...Object.values(message.sections ?? {})].filter(Boolean).join('\n');
				if (text) meta('Worker instructions', text);
			} else if (message.role === 'user') {
				const text = typeof message.content === 'string' ? message.content : message.content.map(part => part.type === 'text' ? part.text : '[image]').join('\n');
				components.push(new Spacer(1), new UserMessageComponent(firstUser ? assignmentInput(safe(text)) : safe(text)));
				firstUser = false;
			} else if (message.role === 'assistant') {
				const content = message.content.flatMap(part => part.type === 'text' ? [{ type: 'text' as const, text: safe(part.text) }] : []);
				if (content.length || ['error', 'aborted', 'length'].includes(message.stopReason)) {
					components.push(new AssistantMessageComponent({ ...message, content, errorMessage: undefined }, true));
				}
				for (const call of message.content) {
					if (call.type !== 'toolCall') continue;
					const args = JSON.parse(safe(JSON.stringify(call.arguments ?? {})));
					const card = tool(call.name, call.id, args);
					toolCalls.set(call.id, card);
				}
			} else if (message.role === 'toolResult') {
				const card = toolCalls.get(message.toolCallId) ?? tool(message.toolName, message.toolCallId, undefined);
				toolCalls.delete(message.toolCallId);
				card.updateResult({ isError: message.isError, content: message.content.map(part => ({
					type: 'text', text: part.type === 'text' ? safe(part.text) : '[non-text tool output]'
				})) });
			}
		}
		return components;
	};
	return {
		invalidate() { owner = undefined; layout = undefined; },
		render(session: WorkerSession, width: number) {
			const nextLeaf = session.manager.getLeafId();
			if (owner !== session || leaf !== nextLeaf) {
				blocks = rebuild(session);
				owner = session;
				leaf = nextLeaf;
				layout = undefined;
			}
			if (layout?.width !== width) {
				layout = { width, lines: blocks.flatMap(block => block.render(width).map(withoutShellMarkers)) };
			}
			const { partial, missed } = session.liveText;
			if (!partial && !missed) return layout.lines;
			// The streaming tail changes independently of the recorded branch.
			const tail = partial ? new Markdown(safe(partial), 1, 0, getMarkdownTheme())
				: new Text(theme.fg('dim', 'Steer not sent · worker stopped before the next request'), 1, 0);
			return layout.lines.concat('', tail.render(width));
		}
	};
}
