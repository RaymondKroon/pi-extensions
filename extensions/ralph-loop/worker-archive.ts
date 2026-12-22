import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { SessionManager, type FileEntry, type SessionEntry } from '@earendil-works/pi-coding-agent';
import type { WorkerRow } from './worker-monitor.ts';
import { workerTerminalText } from './worker-transcripts.ts';

const START = 'ralph-worker';
const END = 'ralph-worker-outcome';
const filename = /^(\d+)_([a-f0-9-]+)\.jsonl$/;

// Keep provider-only blocks in the live branch for request continuity. The
// disk copy is standard Pi JSONL with the same IDs, not a second execution.
function visible(entry: SessionEntry) {
	if (entry.type !== 'message' || entry.message.role !== 'assistant') return entry;
	const { api, provider, model, thinkingLevel, usage, stopReason, timestamp, content } = entry.message;
	return { ...entry, message: {
		role: 'assistant', api, provider, model, thinkingLevel, usage, stopReason, timestamp,
		content: content.filter(c => c.type !== 'thinking').map(c => c.type === 'text'
			? { type: 'text', text: c.text }
			: { type: 'toolCall', id: c.id, name: c.name, arguments: c.arguments })
	} };
}

// Summaries are display data, never grants, executable messages or task state.
function summary(raw: unknown, id: number, sessionId: string): WorkerRow {
	const row = raw as WorkerRow;
	const text = (value: string) => workerTerminalText(value).replaceAll('\n', ' ');
	if (row.id !== id || row.sessionId !== sessionId || !['review', 'implement', 'investigate'].includes(row.role) ||
		!Number.isFinite(row.elapsedMs)) throw Error('Invalid worker');
	const finished = ['reported', 'blocked', 'failed', 'stale', 'cancelled'].includes(row.status);
	return {
		id, sessionId, task: text(row.task), role: row.role, model: text(row.model), question: text(row.question), scope: text(row.scope),
		status: finished ? row.status : 'cancelled', activity: '', elapsedMs: row.elapsedMs, usage: text(row.usage),
		history: row.history.slice(-96).map(text), omitted: Number.isSafeInteger(row.omitted) ? row.omitted : 0,
		issue: finished ? row.issue && text(row.issue) : 'Interrupted',
		report: finished ? row.report && workerTerminalText(row.report) : 'Interrupted before the outcome was saved.'
	};
}

/** Private per-parent storage. Don't let pi --continue select a restricted
 * worker as a normal parent, or write beside an arbitrary --session path. */
export class WorkerArchive {
	private readonly dir: string;
	private readonly files: string[] = [];
	private warned = false;

	constructor(root: string, readonly parent: string, parentId: string, private warn: (message: string) => void) {
		const key = createHash('sha256').update(JSON.stringify([parent, parentId])).digest('hex');
		this.dir = join(root, key);
		try {
			const dir = lstatSync(this.dir, { throwIfNoEntry: false });
			if (!dir) return;
			if (!dir.isDirectory()) throw Error('Invalid directory');
			this.files = readdirSync(this.dir).filter(file => filename.test(file) && Number.isSafeInteger(parseInt(file)))
				.sort((a, b) => parseInt(b) - parseInt(a));
		} catch { this.warning(); }
	}

	private warning() {
		if (!this.warned) this.warn('Some Ralph worker history could not be saved or read. Check the Pi agent directory.');
		this.warned = true;
	}

	get latest() { return this.files.length ? parseInt(this.files[0]!) : 0; }
	get remaining() { return this.files.length; }

	path(row: WorkerRow) { return join(this.dir, `${row.id}_${row.sessionId}.jsonl`); }

	defer(row: WorkerRow) {
		this.files.unshift(`${row.id}_${row.sessionId}.jsonl`);
	}

	start(manager: SessionManager, row: WorkerRow) {
		let fd: number | undefined;
		const close = () => {
			if (fd === undefined) return;
			try { closeSync(fd); } catch { this.warning(); }
			fd = undefined;
		};
		try {
			mkdirSync(this.dir, { recursive: true, mode: 0o700 });
			if (!lstatSync(this.dir).isDirectory()) throw Error('Invalid directory');
			fd = openSync(this.path(row), 'wx', 0o600);
			manager.appendSessionInfo(`Ralph #${row.id} ${row.role} ${row.task}`);
			manager.appendCustomEntry(START, { ...row });
			for (const entry of [manager.getHeader(), ...manager.getEntries()]) writeFileSync(fd, JSON.stringify(entry) + '\n');
		} catch { close(); this.warning(); return; }
		let saved = true;
		let written = manager.getEntries().length;
		const append = () => {
			if (fd === undefined) return;
			try {
				// Pi can append several entries between public session events.
				const entries = manager.getEntries();
				for (; written < entries.length; written++) writeFileSync(fd, JSON.stringify(visible(entries[written]!)) + '\n');
			}
			catch { saved = false; close(); this.warning(); }
		};
		return {
			get saved() { return saved; },
			append,
			finish: () => {
				try { manager.appendCustomEntry(END, { ...row }); append(); }
				finally { close(); }
			}
		};
	}

	read(count: number) {
		const restored: { manager: SessionManager; row: WorkerRow }[] = [];
		for (const file of this.files.splice(0, count)) {
			try {
				const fd = openSync(join(this.dir, file), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
				let source: string;
				try {
					const stat = fstatSync(fd);
					if (!stat.isFile() || stat.size > 4 * 1024 * 1024) throw Error('Invalid session file');
					source = readFileSync(fd, 'utf8');
				} finally { closeSync(fd); }
				const entries: FileEntry[] = source.trimEnd().split('\n').map(line => JSON.parse(line));
				const header = entries[0];
				if (header?.type !== 'session' || header.parentSession !== this.parent || header.id !== filename.exec(file)![2]) throw Error('Wrong parent');
				// Check the linear chain before walking it (even corrupt files must not loop).
				const ids = new Set<string>();
				let last: string | null = null, data: unknown;
				for (const entry of entries.slice(1)) {
					if (entry.type === 'session' || typeof entry.id !== 'string' || entry.parentId !== last || ids.has(entry.id)) throw Error('Invalid branch');
					ids.add(entry.id);
					last = entry.id;
					if (entry.type === 'custom' && (entry.customType === START || entry.customType === END)) data = entry.data;
				}
				const row = summary(data, parseInt(file), header.id);
				const manager = SessionManager.inMemory(header.cwd, undefined, entries);
				restored.push({ manager, row });
			} catch { this.warning(); }
		}
		return restored;
	}
}
