import { Key, matchesKey, truncateToWidth, wrapTextWithAnsi } from '@earendil-works/pi-tui';
import type { DelegationSettings } from './delegation-settings.ts';
import type { RalphViewTheme } from './view-kit.ts';
import type { WorkerMonitor, WorkerRow } from './worker-monitor.ts';

export function workerHeader(rows: WorkerRow[], settings: DelegationSettings) {
	const count = rows.filter(r => r.status === 'running').length;
	return `Ralph workers · ${settings.enabled ? `${count}/${settings.parallel ? settings.maxAgents : 1} running` : 'disabled'}`;
}

const taskLabel = (row: WorkerRow) => row.task.startsWith('#') ? `task ${row.task}` : row.task;
const duration = (row: WorkerRow) => `${(row.elapsedMs / 1000).toFixed(1)}s`;

export function workerView(monitor: WorkerMonitor, settings: () => DelegationSettings, theme: RalphViewTheme,
	height: () => number, redraw: () => void, close: () => void) {
	let selected: number | undefined;
	let confirming: number | undefined;
	let details = false, offset = 0;
	const timer = setInterval(redraw, 500);
	const dispose = () => clearInterval(timer);
	const dim = (s: string) => theme.fg('dim', s);
	const accent = (s: string) => theme.fg('accent', s);
	const selectedIndex = (rows: WorkerRow[]) => Math.max(0, rows.findIndex(row => row.id === selected));
	return {
		dispose,
		invalidate() {},
		render(width: number) {
			const rows = monitor.rows();
			const index = selectedIndex(rows);
			const row = rows[index];
			selected = row?.id;
			const lines = [theme.bold(workerHeader(rows, settings()))];
			// Pi clips the bottom of inline components. Leave room for wrapped
			// status, footer and chat, then our own header, selection and keys.
			const available = Math.max(1, height() - 9 - (details ? 2 : 5));
			const wrap = (s: string) => wrapTextWithAnsi(s, Math.max(2, width));
			if (!row) {
				lines.push(...wrap('No workers this session. Open /ralph config → Workers to configure delegation.'));
			} else if (details) {
				const body = [
					accent(`#${row.id} · ${row.role} · ${taskLabel(row)} · ${row.status} · ${duration(row)}`),
					row.usage, row.model,
					'', accent(row.issue ? 'Outcome' : row.report ? 'Report' : 'Activity'), row.report || row.activity || row.status,
					...(row.recent.length ? ['', accent('Recent tools · newest first'), ...row.recent] : []),
					'', accent('Assignment'), row.question
				].flatMap(wrap);
				offset = Math.min(offset, Math.max(0, body.length - available));
				lines.push(...body.slice(offset, offset + available));
			} else {
				const first = Math.max(0, Math.min(index - Math.floor(available / 2), rows.length - available));
				for (const item of rows.slice(first, first + available)) {
					const label = `#${item.id} ${item.status.padEnd(9)}${width >= 60 ? ' ' + item.role.padEnd(11) : ''}`;
					const info = item.issue || item.activity || item.question;
					lines.push((item === row ? accent(`› ${label}`) : `  ${label}`) + dim(` · ${info}`));
				}
				lines.push(row.question, row.usage, dim(`${row.role} · ${taskLabel(row)} · ${duration(row)} · ${row.model}`));
			}
			const cancel = row && monitor.canCancel(row.id);
			const keys = details ? '↑↓ scroll · Esc back' : row ? '↑↓ · Enter details · Esc' : 'Esc close';
			lines.push(confirming !== undefined ? accent(`Cancel worker #${confirming}? y / n`) : dim((cancel ? 'c cancel · ' : '') + keys));
			return lines.map(line => truncateToWidth(line, width));
		},
		handleInput(data: string) {
			const rows = monitor.rows();
			const index = selectedIndex(rows);
			const delta = matchesKey(data, Key.up) ? -1 : matchesKey(data, Key.down) ? 1 : 0;
			if (confirming !== undefined) {
				if (data === 'y') monitor.cancel(confirming);
				confirming = undefined;
			} else if (matchesKey(data, Key.escape)) {
				if (!details) { dispose(); close(); return; }
				details = false;
			} else if (data === 'c' && selected !== undefined && monitor.canCancel(selected)) confirming = selected;
			else if (details) offset = Math.max(0, offset + delta);
			else if (delta) selected = rows[index + delta]?.id ?? rows[index]?.id;
			else if (rows.length && matchesKey(data, Key.enter)) { details = true; offset = 0; }
			redraw();
		}
	};
}
