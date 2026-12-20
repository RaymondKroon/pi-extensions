import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { Role } from './delegation-settings.ts';

export type WorkerTranscript = (heading: string, body?: string) => void;
type Launch = (path: string, id: number, role: Role) => Promise<unknown>;

const MAX_PANES = 32;
const MAX_BYTES = 512 * 1024;

const launchPane: Launch = (path, id, role) => promisify(execFile)('zellij', [
	'run', '--direction', 'right', '--name', `Ralph #${id} ${role}`, '--close-on-exit', '--no-focus',
	'--', 'node', join(import.meta.dirname, 'worker-transcript-pane.mjs'), path
], { timeout: 5000 });

// Keep indentation and line breaks, but don't let file contents or model
// output program the terminal (including OSC, C1 and bidi controls).
export const workerTerminalText = (text: string) => text.replace(/\r\n/g, '\n').replace(/\t/g, '    ')
	.replace(/(?!\n)[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ');

/** Opt-in stream for active and future workers. A viewer owns no worker state or controls. */
export class WorkerTranscriptPanes {
	private config?: { warn: (message: string) => void; launch: Launch };
	private panes = new Set<() => void>();

	enable(warn: (message: string) => void, launch = launchPane) {
		if (launch === launchPane && !process.env.ZELLIJ) throw Error('Start Pi inside Zellij.');
		this.config = { warn, launch };
	}

	close() {
		this.config = undefined;
		for (const close of this.panes) close();
	}

	start(id: number, role: Role): WorkerTranscript | undefined {
		const config = this.config;
		if (!config) return;
		if (this.panes.size >= MAX_PANES) {
			config.warn(`No pane for Ralph worker #${id}: close a transcript pane first (limit ${MAX_PANES}).`);
			return;
		}
		let dir: string;
		try { dir = mkdtempSync(join(tmpdir(), 'ralph-worker-')); }
		catch { config.warn(`Cannot create a private socket for Ralph worker #${id}.`); return; }
		const path = join(dir, 'view.sock');
		const server = createServer();
		let viewer: Socket | undefined;
		let pending = '';
		let bytes = 0;
		let limited = false;
		let closed = false;
		const close = () => {
			if (closed) return;
			closed = true;
			pending = '';
			clearTimeout(expiry);
			this.panes.delete(close);
			viewer?.destroy();
			viewer = undefined;
			if (server.listening) server.close();
			try { rmSync(dir, { recursive: true, force: true }); } catch { /* Do not affect the worker. */ }
		};
		const fail = (reason: string) => {
			if (closed) return;
			close();
			config.warn(`Cannot open transcript for Ralph worker #${id}: ${reason}.`);
		};
		const expiry = setTimeout(() => fail('viewer did not connect'), 10_000);
		const flush = () => {
			if (viewer?.writable && !viewer.writableNeedDrain && pending) {
				const chunk = pending;
				pending = '';
				viewer.write(chunk);
			}
		};
		this.panes.add(close);
		server.on('connection', socket => {
			if (closed || viewer) { socket.destroy(); return; }
			viewer = socket;
			clearTimeout(expiry);
			server.close();
			// Input is discarded; this is a one-way stream.
			socket.on('close', close).on('error', close).on('drain', flush).resume();
			flush();
		});
		server.on('error', () => fail('socket unavailable'));
		try {
			server.listen(path, () => {
				if (!closed) void Promise.resolve().then(() => {
					if (!closed) return config.launch(path, id, role);
				}).catch(() => fail('Zellij could not launch the viewer'));
			});
		} catch { fail('socket unavailable'); }
		return (heading, body) => {
			if (closed || limited) return;
			const frame = workerTerminalText(`${heading}\n${body === undefined ? '' : `${body}\n`}\n`);
			bytes += Buffer.byteLength(frame);
			if (bytes > MAX_BYTES) {
				limited = true;
				pending += '[Transcript limit reached; worker continues. See /ralph workers for the final status.]\n';
			} else pending += frame;
			flush();
		};
	}
}
