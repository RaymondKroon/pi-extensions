import { SessionManager } from '@earendil-works/pi-coding-agent';
import type { Message, UserMessage } from '@earendil-works/pi-ai';
import type { WorkerArchive } from './worker-archive.ts';
import type { Selection } from './worker-runner.ts';
import { workerTerminalText } from './worker-transcripts.ts';

// One linear Pi branch per admission. Never open a parent session file or
// bootstrap a second extension host (and its tools, hooks and permissions).
export class WorkerSession {
	readonly manager: SessionManager;
	private accepting = false;
	private queued?: UserMessage;
	private sending?: UserMessage;
	private partial = '';
	private missed = false;
	recording?: ReturnType<WorkerArchive['start']>;

	constructor(selection: Selection | SessionManager, cwd?: string, parentSession?: string) {
		if (selection instanceof SessionManager) {
			this.manager = selection;
			return;
		}
		this.manager = SessionManager.inMemory(cwd, { parentSession });
		this.manager.appendModelChange(selection.model.provider, selection.model.id);
		this.manager.appendThinkingLevelChange(selection.thinking);
	}

	get canSteer() { return this.accepting && !this.pending; }
	get pending() { return !!(this.queued || this.sending); }

	steer(text: string) {
		if (!this.canSteer || text.length > 2000) return false;
		const content = workerTerminalText(text).trim();
		if (!content || content.length > 2000) return false;
		this.queued = { role: 'user', content, timestamp: Date.now() };
		return true;
	}

	// Only agent-core polls this, at a turn boundary. Nothing here can start
	// another loop, interrupt a permission check or change executable tools.
	takeSteering() {
		if (!this.queued) return [];
		this.sending = this.queued;
		this.queued = undefined;
		return [this.sending];
	}

	requestStarted() {
		this.accepting = true;
		const sent = this.sending?.content;
		this.sending = undefined;
		return sent;
	}

	close() {
		this.accepting = false;
		this.missed = this.pending;
		this.queued = this.sending = undefined;
		this.partial = '';
	}

	stream(delta: string) { this.partial += delta; }
	append(message: Message) {
		this.manager.appendMessage(message);
		this.recording?.append();
		this.partial = '';
	}

	// Local, explicit session inspection only. Whitelist visible fields rather
	// than serializing Pi messages (thinking, signatures, provider errors…).
	inspect(showTools: boolean) {
		const lines: string[] = [];
		const branch = this.manager.getBranch();
		const lastMessage = branch.findLast(e => e.type === 'message');
		let assignment = true;
		for (const entry of branch) {
			if (entry.type !== 'message') continue;
			const m = entry.message;
			if (m.role === 'user') {
				// The dashboard already renders the assignment and file scope.
				if (typeof m.content === 'string') {
					if (!assignment) lines.push(`You › ${m.content}`);
					else if (showTools) lines.push('Task input › ' + m.content);
				}
				assignment = false;
			} else if (m.role === 'assistant' && m.stopReason !== 'error' && m.stopReason !== 'aborted') {
				// Don't duplicate the final JSON beside the validated outcome.
				if (!showTools && entry === lastMessage && m.stopReason === 'stop') continue;
				for (const part of m.content) {
					if (part.type === 'text' && part.text) lines.push(`Worker › ${part.text}`);
					if (part.type === 'toolCall') {
						const args = part.arguments ?? {};
						const path = typeof args.path === 'string' ? args.path : '';
						lines.push(`→ ${part.name} ${showTools ? JSON.stringify(args, null, 2) : path + (typeof args.offset === 'number' ? ':' + args.offset : '')}`);
					}
				}
			} else if (m.role === 'toolResult' && !m.isError) {
				const text = m.content.map(c => c.type === 'text' ? c.text : '').join('\n');
				lines.push(`← ${m.toolName} · ${text.length} characters` + (showTools ? `\n${text}` : ''));
			}
		}
		if (this.partial) lines.push('Worker › ' + this.partial);
		if (this.missed) lines.push('Steer not sent · worker stopped before the next request');
		return lines.map(workerTerminalText);
	}
}
