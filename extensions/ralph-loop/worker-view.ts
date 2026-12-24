import { Input, Key, matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi, type TUI } from '@earendil-works/pi-tui';
import type { DelegationSettings } from './delegation-settings.ts';
import type { RalphViewTheme } from './view-kit.ts';
import { workerTerminalText } from './worker-transcripts.ts';
import { createWorkerTranscript } from './worker-transcript-view.ts';
import type { WorkerMonitor, WorkerRow } from './worker-monitor.ts';

export function workerHeader(rows: WorkerRow[], settings: DelegationSettings) {
	const count = rows.filter(r => r.status === 'running').length;
	return `Ralph workers · ${settings.enabled ? `${count}/${settings.parallel ? settings.maxAgents : 1} running` : 'disabled'}`;
}

const taskLabel = (row: WorkerRow) => row.task.startsWith('#') ? `task ${row.task}` : row.task;
const duration = (row: WorkerRow) => `${(row.elapsedMs / 1000).toFixed(1)}s`;
const rank = (row: WorkerRow) => row.status === 'running' ? 0 : row.status === 'waiting' ? 1 : 2;

export function workerView(monitor: WorkerMonitor, tui: TUI, settings: () => DelegationSettings, theme: RalphViewTheme,
	height: () => number, redraw: () => void, close: () => void, openId?: number,
	followUp?: (id: number, question: string) => number) {
	let selected = openId;
	let confirming: number | undefined;
	let details = openId !== undefined;
	let showTools = details;
	let draft: { id: number; input: Input; followUp: boolean } | undefined;
	let notice = '';
	// An unset offset follows the newest event. Scrolling up pauses following.
	let offset: number | undefined, top = 0, bottom = 0, page = 1;
	const transcript = createWorkerTranscript(tui, theme);
	const timer = setInterval(redraw, 400);
	const dispose = () => clearInterval(timer);
	const dim = (s: string) => theme.fg('dim', s);
	const accent = (s: string) => theme.fg('accent', s);
	const ordered = () => monitor.rows().sort((a, b) => rank(a) - rank(b));
	const selectedIndex = (rows: WorkerRow[]) => Math.max(0, rows.findIndex(row => row.id === selected));
	return {
		dispose,
		invalidate() { transcript.invalidate(); },
		// Nested Pi permission prompts take focus in the editor slot. Don't
		// paint over them; Pi restores overlay focus when the dialog closes.
		focused: true,
		render(width: number) {
			if (!this.focused) return [];
			const rows = ordered();
			const index = selectedIndex(rows);
			const row = rows[index];
			if (row?.id !== selected) { selected = row?.id; offset = undefined; details = showTools = false; }
			const heightLimit = Math.max(3, height() - 2);
			const framed = width >= 24 && heightLimit >= 10;
			const w = Math.max(1, width - (framed ? 4 : 0));
			const h = heightLimit - (framed ? 2 : 0);
			const wrap = (s: string) => wrapTextWithAnsi(s, Math.max(2, w));
			const keys = !row ? ['Esc close'] : details
				? [showTools ? 't compact' : 't full session', '↑↓ scroll', 'Home start', offset === undefined ? 'End follow' : 'End resume follow', ...(rows.length > 1 ? ['←→ switch'] : []), 'Esc back', 'q close']
				: ['Enter open session', '↑↓ select', 'Esc close'];
			if (!details && monitor.older) keys.push(`o older (${monitor.older})`);
			if (row && monitor.canCancel(row.id)) keys.unshift('c cancel');
			if (row && monitor.canSteer(row.id)) keys.unshift('s steer');
			if (details && followUp && row?.status === 'reported') keys.unshift('f follow up');
			const footer: string[] = [];
			if (draft) {
				footer.push(accent(`${draft.followUp ? 'Ask' : 'Steer'} #${draft.id} · Enter send · Esc discard`),
					...wrap(draft.followUp ? 'Sends this transcript to the worker model. No tools. Counts as a new launch and may cost money.' : 'May add a model turn').map(dim),
					...draft.input.render(Math.max(4, w)));
				if (draft.input.getValue().length > 2000) footer.push(accent('Too long · 2000 characters max'));
			} else if (confirming !== undefined) footer.push(accent(`Cancel worker #${confirming}? y / n`));
			else {
				if (notice) footer.push(...wrap(notice).map(accent));
				else if (row && monitor.pending(row.id)) footer.push(accent('Steer queued for next turn'));
				let line = '';
				for (const key of keys) {
					if (line && visibleWidth(line + ' · ' + key) > w) {
						footer.push(dim(line));
						line = '';
					}
					line += (line ? ' · ' : '') + key;
				}
				footer.push(dim(line));
			}
			const room = Math.max(1, h - footer.length);
			const lines: string[] = [];
			if (!details) lines.push(theme.bold(workerHeader(rows, settings()) + (rows.length ? ` · ${index + 1}/${rows.length}` : '')));
			if (!row) {
				lines.push('', ...wrap('No workers this session. This view updates when a worker starts.'), '',
					...wrap(settings().enabled ? 'Ask Ralph to delegate a specific task. Running and recent workers will appear here.'
						: 'Delegation is off. Open /ralph config → Workers to enable it.'));
			} else {
				if (!details) {
					const count = Math.min(rows.length, Math.max(1, Math.floor(room / 3)));
					const first = Math.max(0, Math.min(index - Math.floor(count / 2), rows.length - count));
					for (const item of rows.slice(first, first + count)) {
						const label = `#${item.id} ${item.status.padEnd(9)} ${w >= 54 ? item.role.padEnd(11) + ' ' : ''}`;
						const reason = item.issue && item.issue.toLowerCase() !== item.status ? item.issue + ' · ' : '';
						const info = reason + item.question;
						lines.push((item === row ? accent(`› ${label}`) : `  ${label}`) + info);
					}
					lines.push(dim('─'.repeat(w)));
				}
				lines.push(theme.bold(`#${row.id} ${row.role} · ${row.status} · ${duration(row)} · ${taskLabel(row)}`));
				if (room - lines.length > 3) lines.push(dim(row.model), row.usage);
				const body = [accent('Assignment'), ...wrap(row.question), ...wrap(row.scope).map(dim), ''];
				const session = details && showTools ? monitor.session(row.id) : undefined;
				const heading = details ? `Pi session · ${row.sessionId.slice(-8)} · ${showTools ? 'full transcript' : 'compact'}` : 'Activity';
				body.push(accent(heading));
				if (details && showTools) {
					const file = monitor.file(row);
					body.push(...wrap(file ? 'Saved · ' + workerTerminalText(file) : 'In memory only').map(dim));
				}
				let nativeLines: readonly string[] = [];
				if (session) {
					try { nativeLines = transcript.render(session, w); }
					catch { nativeLines = ['Cannot display this worker session.']; }
				}
				if (nativeLines.length) {
					for (const line of nativeLines) body.push(line);
				} else {
					const messages = details && !showTools ? monitor.inspect(row.id) : [];
					if (!messages.length && row.omitted) body.push(dim(`${row.omitted} earlier events omitted`));
					for (const event of messages.length ? messages : row.history) body.push(...wrap(event));
				}
				if (row.report) body.push('', accent(row.issue ? 'Outcome' : 'Report'), ...wrap(row.report));
				else body.push(...wrap(row.activity || row.status).map(accent));
				page = Math.max(1, room - lines.length);
				bottom = Math.max(0, body.length - page);
				top = Math.min(offset ?? bottom, bottom);
				lines.push(...body.slice(top, top + page));
			}
			const content = lines.slice(0, room);
			while (content.length < room) content.push('');
			content.push(...footer.slice(0, h - room));
			const fit = (s: string) => truncateToWidth(s, w, '…');
			if (!framed) return content.map(fit);
			const bar = '─'.repeat(width - 2);
			return [dim(`╭${bar}╮`), ...content.map(line => {
				const text = fit(line);
				return dim('│ ') + text + ' '.repeat(w - visibleWidth(text)) + dim(' │');
			}), dim(`╰${bar}╯`)];
		},
		handleInput(data: string) {
			const rows = ordered();
			const index = selectedIndex(rows);
			const delta = matchesKey(data, Key.up) ? -1 : matchesKey(data, Key.down) ? 1 : 0;
			notice = '';
			if (draft) {
				if (matchesKey(data, Key.escape)) draft = undefined;
				else if (matchesKey(data, Key.enter)) {
					const text = draft.input.getValue();
					if (text.trim() && text.length <= 2000) {
						if (draft.followUp && followUp) {
							try { selected = followUp(draft.id, text); }
							catch (error) { notice = 'Not sent · ' + workerTerminalText(error instanceof Error ? error.message : 'Unavailable'); }
						} else if (!monitor.steer(draft.id, text)) notice = `Not sent · #${draft.id} unavailable`;
						draft = undefined;
						offset = undefined;
					}
				} else {
					draft.input.handleInput(data);
					const value = draft.input.getValue();
					const safe = workerTerminalText(value).replaceAll('\n', ' ');
					if (safe !== value) draft.input.setValue(safe);
				}
			} else if (confirming !== undefined) {
				if (data === 'y') monitor.cancel(confirming);
				confirming = undefined;
			} else if (data === 'q' || matchesKey(data, Key.alt('w')) || matchesKey(data, Key.escape)) {
				if (!details || !matchesKey(data, Key.escape)) { dispose(); close(); return; }
				details = showTools = false;
				offset = undefined;
			} else if (selected !== undefined && ((data === 's' && monitor.canSteer(selected)) ||
				(data === 'f' && details && followUp && rows[index]?.status === 'reported'))) {
				draft = { id: selected, input: new Input(), followUp: data === 'f' };
				draft.input.focused = true;
			} else if (data === 'c' && selected !== undefined && monitor.canCancel(selected)) confirming = selected;
			else if (details) {
				if (data === 't') {
					showTools = !showTools;
					offset = undefined;
				} else if (matchesKey(data, Key.left) || matchesKey(data, Key.right)) {
					const step = matchesKey(data, Key.left) ? -1 : 1;
					selected = rows[(index + step + rows.length) % rows.length]?.id;
					offset = undefined;
				} else if (matchesKey(data, Key.home)) offset = 0;
				else if (matchesKey(data, Key.end)) offset = undefined;
				else {
					const move = matchesKey(data, Key.pageUp) ? -page : matchesKey(data, Key.pageDown) ? page : delta;
					if (move) offset = top + move >= bottom ? undefined : Math.max(0, top + move);
				}
			} else if (data === 'o' && monitor.older) {
				monitor.loadOlder();
				selected = ordered()[rows.length]?.id ?? selected;
			} else if (delta) selected = rows[index + delta]?.id ?? rows[index]?.id;
			else if (rows.length && matchesKey(data, Key.enter)) { details = showTools = true; offset = undefined; }
			redraw();
		}
	};
}
