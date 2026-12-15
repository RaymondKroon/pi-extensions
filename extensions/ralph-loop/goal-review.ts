import { stripVTControlCharacters } from 'node:util';
import { getMarkdownTheme, type Theme } from '@earendil-works/pi-coding-agent';
import {
	getKeybindings, Key, Markdown, matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi,
	type TuiMouseEvent
} from '@earendil-works/pi-tui';
import { COMMIT_POLICIES, type CommitPolicy } from './commit-policy.ts';
import type { RalphViewKeybindings } from './view-kit.ts';

export interface ReviewChoice {
	action: 'start' | 'edit' | 'chat';
	commitPolicy: CommitPolicy;
}

interface ReviewOptions {
	title: string;
	goal: string;
	summary: string;
	commitPolicy: CommitPolicy;
	tasks: string[];
	height: () => number;
	theme: Pick<Theme, 'fg' | 'bg' | 'bold' | 'getBgAnsi'>;
	keybindings?: RalphViewKeybindings;
	requestRender: () => void;
	done: (choice: ReviewChoice) => void;
}

/** Add breathing room to plain-text sections without changing the saved draft. */
function reviewMarkdown(body: string): string {
	const text = stripVTControlCharacters(body);
	if (/^\s*(```|~~~)/m.test(text)) return text;
	return text.replace(/^(objective|goal|acceptance criteria|requirements|constraints|out of scope|verification|tests?):[ \t]*/gim,
		(_, label: string) => `\n\n### ${label}\n\n`).trim();
}

/** Show a complete objective or just the status, never a clipped Markdown excerpt. */
export function createDraftPreview(body: string, theme: Pick<Theme, 'fg' | 'bold'>) {
	const lines = stripVTControlCharacters(body).split('\n').map(line => line.trim());
	const heading = lines.findIndex(line => /^(?:#{1,6}\s+)?acceptance criteria:?$/i.test(line));
	const objective = lines.slice(0, heading < 0 ? undefined : heading)
		.map(line => line.replace(/^#{1,6}\s+/, '').replace(/\*\*|`/g, '').replace(/^(?:objective|goal)(?::\s*|$)/i, ''))
		.find(Boolean);
	let count = 0;
	if (heading >= 0) {
		for (const line of lines.slice(heading + 1)) {
			if (/^#|^[A-Za-z ]+:$/.test(line)) break;
			if (/^(?:[-*+]|\d+[.)])\s/.test(line)) count++;
		}
	}
	const label = count ? `Goal draft · ${count} ${count === 1 ? 'criterion' : 'criteria'}` : 'Goal draft';
	return {
		invalidate() {},
		render(width: number) {
			const title = theme.fg('accent', theme.bold(width >= visibleWidth(label) ? label : 'Goal draft'));
			const hint = theme.fg('accent', '/ralph draft') + (width >= 40 ? ' to review · refine in chat' : width >= 22 ? ' to review' : '');
			const summary = objective ? wrapTextWithAnsi(objective, Math.max(1, width)) : [];
			return [title, ...(summary.length <= 3 ? summary : []), hint].map(line => truncateToWidth(line, width));
		}
	};
}

/** Only the review body scrolls. A bare Enter never starts a loop. */
export function createGoalReview(options: ReviewOptions) {
	const { theme } = options;
	let commitPolicy = options.commitPolicy;
	const done = (action: ReviewChoice['action']) => options.done({ action, commitPolicy });
	const cyclePolicy = () => {
		commitPolicy = COMMIT_POLICIES[(COMMIT_POLICIES.indexOf(commitPolicy) + 1) % COMMIT_POLICIES.length]!;
		options.requestRender();
	};
	const keys = options.keybindings ?? getKeybindings();
	const text = (value: string) => theme.fg('customMessageText', value);
	const accent = (value: string) => theme.fg('accent', value);
	const goal = new Markdown(reviewMarkdown(options.goal), 0, 0, getMarkdownTheme(), { color: text },
		{ preserveOrderedListMarkers: true, renderLatex: false });
	let top = 0;
	let page = 1;
	let maxTop = 0;
	let buttonRow = -1;
	let buttonColumn = 0;
	let buttons: string[] = [];
	let policyLabel = '';
	const choices: ReviewChoice['action'][] = ['start', 'edit', 'chat'];
	const scroll = (offset: number) => {
		top = Math.max(0, Math.min(maxTop, offset));
		options.requestRender();
	};

	return {
		invalidate: () => goal.invalidate(),
		render(width: number): string[] {
			const height = Math.max(1, options.height());
			// Cover the entire transcript, including the margins around a short
			// goal. Keep the reading column narrow on wide terminals.
			const framed = width >= 36 && height >= 10;
			const panelWidth = Math.min(width, 96);
			const margin = Math.floor((width - panelWidth) / 2);
			const inset = framed ? 3 : 0;
			const inner = Math.max(1, panelWidth - 2 * inset);
			const body = [
				...wrapTextWithAnsi(options.summary, inner).map(text),
				'', ...goal.render(inner)
			];
			if (options.tasks.length) {
				body.push('', accent(theme.bold('Open tasks carried over')));
				for (const task of options.tasks) body.push(...wrapTextWithAnsi(stripVTControlCharacters(task), inner).map(text));
			}
			const header = height >= 4 ? [accent(theme.bold(options.title))] : [];
			if (framed) header.push('');
			const showHint = height >= 5;
			const borders = framed ? 2 : 0;
			policyLabel = `[C] Commit policy: ${commitPolicy}`;
			if (visibleWidth(policyLabel) > inner) policyLabel = `[C] ${commitPolicy}`;
			const showPolicy = height >= 2;
			page = height - borders - header.length - Number(showHint) - Number(showPolicy) - 1;
			maxTop = Math.max(0, body.length - page);
			top = Math.min(top, maxTop);
			const lines = [...header, ...body.slice(top, top + page)];
			if (showHint) {
				const range = `${top + 1}–${Math.min(top + page, body.length)}/${body.length}`;
				lines.push(maxTop ? text(`${range}  ↑↓ scroll · PgUp/PgDn · Home/End`) : accent('─'.repeat(inner)));
			}
			if (showPolicy) {
				const scope = '  ·  this loop only';
				lines.push(accent(theme.bold(policyLabel)) + (visibleWidth(policyLabel + scope) <= inner ? text(scope) : ''));
			}
			const above = Math.floor((height - borders - lines.length - 1) / 2);
			buttonRow = above + Number(framed) + lines.length;
			buttonColumn = margin + inset;
			buttons = ['[Y] Yes, save & start', '[E] Edit', '[N/Esc] No, refine in chat'];
			if (visibleWidth(buttons.join('  ')) > inner) buttons = ['Y Start', 'E Edit', 'N/Esc Refine in chat'];
			if (visibleWidth(buttons.join('  ')) > inner) buttons = ['Y Yes', 'E Edit', 'N/Esc No'];
			if (visibleWidth(buttons.join('  ')) > inner) buttons = ['Y', 'E', 'N'];
			lines.push(accent(theme.bold(buttons.join('  '))));

			const panel = lines.map(line => {
				const content = truncateToWidth(line, inner, '…', true);
				return framed ? accent('│') + '  ' + content + '  ' + accent('│') : content;
			});
			if (framed) {
				const rule = '─'.repeat(panelWidth - 2);
				panel.unshift(accent(`╭${rule}╮`));
				panel.push(accent(`╰${rule}╯`));
			}
			const left = ' '.repeat(margin);
			const right = ' '.repeat(width - panelWidth - margin);
			// Truncation and Markdown can reset all colors mid-line. Reapply the
			// background there too, including the padding before the right edge.
			const background = theme.getBgAnsi('customMessageBg');
			const blank = theme.bg('customMessageBg', ' '.repeat(width));
			const screen = Array<string>(height).fill(blank);
			panel.forEach((line, row) => {
				screen[above + row] = theme.bg('customMessageBg', left + line.replace(/\x1b\[(?:0|49)?m/g, '$&' + background) + right);
			});
			return screen;
		},
		handleInput(data: string) {
			if (keys.matches(data, 'tui.select.cancel') || matchesKey(data, 'n') || data === 'N') done('chat');
			else if ((matchesKey(data, 'c') || data === 'C') && options.height() >= 2) cyclePolicy();
			else if (matchesKey(data, 'e') || data === 'E') done('edit');
			else if (matchesKey(data, 'y') || data === 'Y') done('start');
			else if (keys.matches(data, 'tui.select.down') || data === 'j') scroll(top + 1);
			else if (keys.matches(data, 'tui.select.up') || data === 'k') scroll(top - 1);
			else if (keys.matches(data, 'tui.select.pageDown')) scroll(top + page);
			else if (keys.matches(data, 'tui.select.pageUp')) scroll(top - page);
			else if (matchesKey(data, Key.home)) scroll(0);
			else if (matchesKey(data, Key.end)) scroll(maxTop);
		},
		handleMouse(event: TuiMouseEvent) {
			if (event.type === 'wheel') {
				scroll(top + (event.wheelDelta ?? 0));
				return { handled: true };
			}
			if (event.type !== 'click' || event.button !== 'left') return;
			if (event.y === buttonRow - 1 && event.x >= buttonColumn && event.x < buttonColumn + visibleWidth(policyLabel)) {
				cyclePolicy();
				return { handled: true };
			}
			if (event.y !== buttonRow) return;
			let left = buttonColumn;
			for (const [index, label] of buttons.entries()) {
				const right = left + visibleWidth(label);
				if (event.x >= left && event.x < right) {
					done(choices[index]!);
					return { handled: true };
				}
				left = right + 2;
			}
		}
	};
}
