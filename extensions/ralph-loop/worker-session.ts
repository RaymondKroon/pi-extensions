import { SessionManager } from '@earendil-works/pi-coding-agent';
import type { Message, UserMessage } from '@earendil-works/pi-ai';
import type { WorkerArchive } from './worker-archive.ts';
import { workerTerminalText } from './worker-transcripts.ts';

export const workerOutputLimit = 'Model response hit its output limit before producing a report.';
type InspectionMode = 'compact' | 'evidence';

// The dashboard keeps the Pi branch after its AgentSession is disposed.
export class WorkerSession {
	private send?: (message: UserMessage) => void;
	private queued?: UserMessage;
	private partial = '';
	private missed = false;
	private inspection?: { mode: InspectionMode; leaf: string | null; partial: string; missed: boolean; lines: string[] };
	recording?: ReturnType<WorkerArchive['start']>;

	constructor(readonly manager = SessionManager.inMemory()) {}

	get canSteer() { return !!this.send && !this.pending; }
	get pending() { return !!this.queued; }
	get liveText() { return { partial: this.partial, missed: this.missed }; }

	steer(text: string) {
		if (!this.canSteer || text.length > 2000) return false;
		const content = workerTerminalText(text).trim();
		if (!content || content.length > 2000) return false;
		this.queued = { role: 'user', content, timestamp: Date.now() };
		this.send!(this.queued);
		return true;
	}

	requestStarted(send: (message: UserMessage) => void) {
		this.send = send;
		const sent = this.queued?.content;
		this.queued = undefined;
		return sent;
	}

	close() {
		this.send = undefined;
		this.missed = this.pending;
		this.queued = undefined;
		this.partial = '';
	}

	messageEnded() { this.partial = ''; }
	stream(delta: string) { this.partial += delta; }
	append(message: Message) {
		this.manager.appendMessage(message);
		this.recording?.append();
		this.partial = '';
	}

	get lastStopReason() {
		const entry = this.manager.getBranch().findLast(e => e.type === 'message' && e.message.role === 'assistant');
		return entry?.type === 'message' && entry.message.role === 'assistant' ? entry.message.stopReason : undefined;
	}

	// Local, explicit session inspection only. Whitelist visible fields rather
	// than serializing Pi messages (thinking, signatures, provider errors…).
	inspect(mode: InspectionMode) {
		const leaf = this.manager.getLeafId();
		const cached = this.inspection;
		if (cached?.mode === mode && cached.leaf === leaf && cached.partial === this.partial && cached.missed === this.missed) return cached.lines;
		const showTools = mode === 'evidence';
		const lines: string[] = [];
		const branch = this.manager.getBranch();
		const lastMessage = branch.findLast(e => e.type === 'message');
		let assignment = true;
		for (const entry of branch) {
			if (entry.type !== 'message') continue;
			const m = entry.message;
			if (m.role === 'user') {
				// The dashboard already renders the assignment and file scope.
				const text = typeof m.content === 'string' ? m.content : m.content.map(c => c.type === 'text' ? c.text : '').join('');
				if (!assignment) lines.push(`You › ${text}`);
				else if (showTools) lines.push('Task input › ' + text);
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
				lines.push(`← ${m.toolName} · ${text.length} characters` + (showTools && text ? `\n${text}` : ''));
			}
		}
		if (this.partial) lines.push('Worker › ' + this.partial);
		if (this.missed) lines.push('Steer not sent · worker stopped before the next request');
		const safe = lines.map(workerTerminalText);
		this.inspection = { mode, leaf, partial: this.partial, missed: this.missed, lines: safe };
		return safe;
	}
}
