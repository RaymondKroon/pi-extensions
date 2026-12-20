import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { DelegationSettings } from './delegation-settings.ts';
import type { WorkerMonitor } from './worker-monitor.ts';
import { workerHeader } from './worker-view.ts';

async function openPane(socket: string) {
	if (!process.env.ZELLIJ) throw Error('Start Pi inside Zellij, or use /ralph workers.');
	await promisify(execFile)('zellij', ['run', '--direction', 'right', '--name', 'Ralph workers',
		'--close-on-exit', '--no-focus', '--', 'node', join(import.meta.dirname, 'worker-pane.mjs'), socket], { timeout: 5000 });
}

/** A single local, one-way viewer. The pane never owns a worker or its lifetime. */
export class WorkerPane {
	private cleanup?: () => void;
	close() { this.cleanup?.(); }

	async open(monitor: WorkerMonitor, settings: () => DelegationSettings, launch = openPane) {
		if (this.cleanup) throw Error('A Ralph workers pane is already open.');
		monitor.loadRecent();
		const dir = mkdtempSync(join(tmpdir(), 'ralph-view-'));
		const path = join(dir, 'view.sock');
		const server = createServer();
		let viewer: Socket | undefined;
		let timer: ReturnType<typeof setInterval> | undefined;
		const close = () => {
			if (this.cleanup !== close) return;
			this.cleanup = undefined;
			clearTimeout(expiry);
			clearInterval(timer);
			viewer?.destroy();
			if (server.listening) server.close();
			rmSync(dir, { recursive: true, force: true });
		};
		this.cleanup = close;
		const expiry = setTimeout(close, 10000);
		server.on('connection', socket => {
			if (viewer || this.cleanup !== close) { socket.destroy(); return; }
			viewer = socket;
			clearTimeout(expiry);
			server.close();
			socket.on('close', close).on('error', close).resume();
			let previous = '';
			const send = () => {
				if (!socket.writable || socket.writableNeedDrain) return;
				const rows = monitor.rows();
				const frame = JSON.stringify({ header: workerHeader(rows, settings()), rows: rows.map(row => [
					`#${row.id} ${row.role} ${row.task} · ${row.status} · ${Math.floor(row.elapsedMs / 1000)}s`,
					row.activity || row.question.slice(0, 200), row.model, row.usage
				]) });
				if (frame !== previous) socket.write(frame + '\n');
				previous = frame;
			};
			send();
			timer = setInterval(send, 500);
		});
		try {
			await new Promise<void>((resolve, reject) => {
				server.once('error', reject);
				server.listen(path, resolve);
			});
			if (this.cleanup === close) await launch(path);
		} catch (error) {
			close();
			throw error;
		}
	}
}
