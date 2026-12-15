import { beforeAll, expect, test } from 'bun:test';
import { stripVTControlCharacters } from 'node:util';
import { initTheme } from '@earendil-works/pi-coding-agent';
import { visibleWidth, type TuiMouseEvent } from '@earendil-works/pi-tui';
import { createGoalReview, type ReviewChoice } from './goal-review.ts';

beforeAll(() => { initTheme(); });

function review(goal = Array.from({ length: 60 }, (_, i) => `- Criterion ${i + 1} 📱`).join('\n')) {
	const choices: ReviewChoice[] = [];
	let rows = 9;
	const view = createGoalReview({
		title: 'Save this goal and start Ralph?',
		summary: '2 open / 3 tasks',
		commitPolicy: 'manual',
		goal,
		tasks: ['• [Web] Display totals', '• [API] Retain orders'],
		height: () => rows,
		theme: {
			fg: (_, value) => value,
			bold: value => value,
			bg: (color, value) => color === 'customMessageBg' ? `\x1b[45m${value}\x1b[49m` : value,
			getBgAnsi: () => '\x1b[45m'
		},
		requestRender() {},
		done: choice => choices.push(choice)
	});
	const render = (width = 80, height = rows) => {
		rows = height;
		const lines = view.render(width);
		expect(lines).toHaveLength(rows);
		expect(lines.every(line => visibleWidth(line) === width)).toBe(true);
		expect(lines.every(line => line.startsWith('\x1b[45m') && line.endsWith('\x1b[49m'))).toBe(true);
		expect(lines.some(line => /\x1b\[0m(?!\x1b\[45m)/.test(line))).toBe(false);
		return lines.map(line => stripVTControlCharacters(line).trimEnd());
	};
	return { view, render, choices };
}

test('long reviews scroll by line, page, wheel and end without losing the title or actions', () => {
	const { view, render, choices } = review();
	const first = render();
	expect(first.join('\n')).toContain('Criterion 1 📱');
	expect(first.at(-3)).toContain('↑↓ scroll');
	expect(first.at(-2)).toContain('[C] Commit policy: manual');
	expect(first.at(-1)).toContain('Yes, save & start');
	expect(first.at(-1)).toContain('No, refine in chat');
	view.handleInput('\x1b[B');
	expect(render().at(-3)).toStartWith('2–');
	view.handleInput('\x1b[6~');
	expect(render().at(-3)).toStartWith('7–');
	view.handleInput('\x1b[5~');
	view.handleMouse({ type: 'wheel', wheelDelta: -3 } as TuiMouseEvent);
	expect(render()).toEqual(first);
	view.handleInput('\x1b[F');
	const last = render();
	expect(last.join('\n')).toContain('Criterion 60 📱');
	expect(last.join('\n')).toContain('[API] Retain orders');
	expect(last[0]).toBe(first[0]);
	expect(last.slice(-2)).toEqual(first.slice(-2));
	view.handleInput('\x1b[H');
	expect(render()).toEqual(first);
	expect(choices).toEqual([]);
});

test('resize clamps the scroll position and retains buttons in a short, narrow terminal', () => {
	const { view, render } = review();
	render(25, 5);
	view.handleInput('\x1b[F');
	expect(render(25, 5).at(-1)).toBe('Y Yes  E Edit  N/Esc No');
	view.invalidate();
	expect(render(90, 20).join('\n')).toContain('[API] Retain orders');
	expect(render(18, 3).at(-1)).toBe('Y  E  N');
});

test('plain labels and Markdown render as distinct sections, not one block', () => {
	const { render } = review('Objective: Mobile checkout\nAcceptance criteria:\n- **Total** visible\n- Payment works\nConstraints: No new packages');
	const text = render(72, 32).map(line => line.replaceAll('│', '').trim()).join('\n');
	expect(text).toContain('Objective\n\nMobile checkout');
	expect(text).toContain('Acceptance criteria\n\n- Total visible\n- Payment works');
	expect(text).toContain('Constraints\n\nNo new packages');
	expect(text).toContain('Open tasks carried over\n• [Web] Display totals');
});

test('a short review covers the whole transcript and only the centered controls are clickable', () => {
	const { render, view, choices } = review('Small goal.');
	const lines = render(151, 42);
	expect(lines[0]).toBe('');
	expect(lines.at(-1)).toBe('');
	expect(lines.some(line => line.trim().startsWith('╭─'))).toBe(true);
	expect(lines.some(line => line.trim().startsWith('╰─'))).toBe(true);
	const y = lines.findIndex(line => line.includes('[Y]'));
	const click = (x: number) => view.handleMouse({ type: 'click', button: 'left', x, y } as TuiMouseEvent);
	click(1);
	expect(choices).toEqual([]);
	click(lines[y]!.indexOf('[E]'));
	expect(choices).toEqual([{ action: 'edit', commitPolicy: 'manual' }]);
});

test('C cycles in place, keeping the scroll position and returning the selected policy on edit', () => {
	const { view, render, choices } = review();
	render();
	view.handleInput('\x1b[F');
	const end = render();
	for (const [key, policy] of [['c', 'milestone'], ['C', 'task'], ['c', 'manual']]) {
		view.handleInput(key);
		const lines = render();
		expect(lines.slice(0, -2)).toEqual(end.slice(0, -2));
		expect(lines.at(-2)).toBe(`[C] Commit policy: ${policy}  ·  this loop only`);
	}
	view.handleInput('c');
	expect(render(18, 3).at(-2)).toBe('[C] milestone');
	expect(choices).toEqual([]);
	view.handleInput('e');
	expect(choices).toEqual([{ action: 'edit', commitPolicy: 'milestone' }]);
});

test('clicking the centered policy label cycles it without starting the loop', () => {
	const { view, render, choices } = review('Small goal.');
	const lines = render(151, 42);
	const y = lines.findIndex(line => line.includes('[C]'));
	const click = (x: number) => view.handleMouse({ type: 'click', button: 'left', x, y } as TuiMouseEvent);
	expect(click(lines[y]!.indexOf('[C]') - 1)).toBeUndefined();
	expect(click(lines[y]!.indexOf('manual') + 6)).toBeUndefined();
	expect(click(lines[y]!.indexOf('manual'))).toEqual({ handled: true });
	expect(render(151)[y]).toContain('[C] Commit policy: milestone');
	expect(choices).toEqual([]);
	view.handleInput('y');
	expect(choices).toEqual([{ action: 'start', commitPolicy: 'milestone' }]);
});

test('only explicit start activates the goal; Esc and No return to chat', () => {
	for (const [key, choice] of [['\x1b', 'chat'], ['n', 'chat'], ['e', 'edit'], ['Y', 'start']] as const) {
		const { view, render, choices } = review();
		render();
		view.handleInput('\r');
		expect(choices).toEqual([]);
		view.handleInput(key);
		expect(choices).toEqual([{ action: choice, commitPolicy: 'manual' }]);
	}
	const { view, render, choices } = review();
	const page = render();
	view.handleMouse({ type: 'click', button: 'left', x: 2, y: page.length - 1 } as TuiMouseEvent);
	expect(choices).toEqual([{ action: 'start', commitPolicy: 'manual' }]);
});
