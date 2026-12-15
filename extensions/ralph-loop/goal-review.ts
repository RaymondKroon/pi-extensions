import { stripVTControlCharacters } from 'node:util';
import { getMarkdownTheme } from '@earendil-works/pi-coding-agent';
import {
	getKeybindings, Key, Markdown, matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi,
	type TuiMouseEvent
} from '@earendil-works/pi-tui';
import type { RalphViewKeybindings, RalphViewTheme } from './view-kit.ts';

export type ReviewChoice = 'start' | 'edit' | 'chat';

interface ReviewOptions {
	title: string;
	goal: string;
	summary: string;
	tasks: string[];
	height: () => number;
	theme: RalphViewTheme;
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

/** Only the review body scrolls. A bare Enter never starts a loop. */
export function createGoalReview(options: ReviewOptions) {
	const { theme, done } = options;
	const keys = options.keybindings ?? getKeybindings();
	const goal = new Markdown(reviewMarkdown(options.goal), 0, 0, getMarkdownTheme(), undefined,
		{ preserveOrderedListMarkers: true, renderLatex: false });
	let top = 0;
	let page = 1;
	let maxTop = 0;
	let buttonRow = -1;
	let buttons: string[] = [];
	const choices: ReviewChoice[] = ['start', 'edit', 'chat'];
	const scroll = (offset: number) => {
		top = Math.max(0, Math.min(maxTop, offset));
		options.requestRender();
	};

	return {
		invalidate: () => goal.invalidate(),
		render(width: number): string[] {
			const height = Math.max(1, options.height());
			const inner = Math.max(1, width - 2);
			const body = [
				...wrapTextWithAnsi(options.summary, inner).map(line => theme.fg('dim', line)),
				'', ...goal.render(inner)
			];
			if (options.tasks.length) {
				body.push('', theme.fg('accent', 'Open tasks carried over'));
				for (const task of options.tasks) body.push(...wrapTextWithAnsi(stripVTControlCharacters(task), inner));
			}
			const header = height >= 4 ? [theme.fg('accent', theme.bold(options.title))] : [];
			const showHint = height >= 5;
			page = Math.max(0, height - header.length - Number(showHint) - 1);
			maxTop = Math.max(0, body.length - page);
			top = Math.min(top, maxTop);
			const lines = [...header, ...body.slice(top, top + page).map(line => ` ${line}`)];
			if (showHint) {
				const range = `${top + 1}–${Math.min(top + page, body.length)}/${body.length}`;
				lines.push(theme.fg('dim', maxTop ? `${range}  ↑↓ scroll · PgUp/PgDn · Home/End` : '─'.repeat(width)));
			}
			buttonRow = lines.length;
			buttons = ['[Y] Yes, save & start', '[E] Edit', '[N/Esc] No, refine in chat'];
			if (visibleWidth(buttons.join('  ')) > width) buttons = ['Y Start', 'E Edit', 'N/Esc Refine in chat'];
			if (visibleWidth(buttons.join('  ')) > width) buttons = ['Y Yes', 'E Edit', 'N/Esc No'];
			if (visibleWidth(buttons.join('  ')) > width) buttons = ['Y', 'E', 'N'];
			lines.push(theme.fg('accent', theme.bold(buttons.join('  '))));
			return lines.map(line => truncateToWidth(line, width));
		},
		handleInput(data: string) {
			if (keys.matches(data, 'tui.select.cancel') || matchesKey(data, 'n') || data === 'N') done('chat');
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
			if (event.type !== 'click' || event.button !== 'left' || event.y !== buttonRow) return;
			let left = 0;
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
