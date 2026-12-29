import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { stripVTControlCharacters } from 'node:util';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initTheme } from '@earendil-works/pi-coding-agent';
import { KeybindingsManager, TUI_KEYBINDINGS, visibleWidth } from '@earendil-works/pi-tui';
import { Backlog } from './backlog.ts';
import extension from './index.ts';
import { createRalphSettings } from './ralph-settings.ts';

/**
 * Drives the real extension module with a fake ExtensionAPI and asserts the
 * cycle lifecycle: context-limit checkpoints, completed-task cycles,
 * iteration/task counters, the max-iterations stop, and the status widget
 * content after every transition.
 */

const RALPH_V1 = `# ralph v2

T 1 - "Task one"

T 2 - "Task two"

T 3 - "Task three"
`;

const RALPH_V2_TASK_ONE_DONE = `# ralph v2

T 1 - "Task one"
D 1

T 2 - "Task two"

T 3 - "Task three"
`;

interface FakeNotification {
	message: string;
	type?: string;
}

interface FakeUserMessage {
	text: string;
	options?: unknown;
}

interface FakeCustomMessage {
	message: { customType?: string; content?: string; details?: string };
	options?: unknown;
}

function createFakePi({ autoDeliver = true } = {}) {
	const handlers = new Map<string, Array<(event: unknown, ctx: unknown) => unknown>>();
	const eventHandlers = new Map<string, Array<(data: unknown) => unknown>>();
	const tools = new Map<string, unknown>();
	const shortcuts = new Map<string, { handler: (ctx: unknown) => unknown }>();
	const commands = new Map<string, { handler: (args: string, ctx: unknown) => unknown }>();
	const entries: Array<{ type: string; customType: string; data: unknown }> = [];
	// Model-visible user turns include turn-triggering custom messages.
	// customMessages retains the actual Pi envelopes.
	const userMessages: FakeUserMessage[] = [];
	const customMessages: FakeCustomMessage[] = [];
	const setModelCalls: Array<{ provider: string; id: string }> = [];
	const setThinkingLevelCalls: string[] = [];
	// Mirrors pi: registered tools are active by default.
	const activeTools: string[] = ['read', 'bash', 'edit', 'write'];

	const pi = {
		on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) => {
			const list = handlers.get(name) ?? [];
			list.push(handler);
			handlers.set(name, list);
		},
		registerTool: (tool: { name: string }) => {
			tools.set(tool.name, tool);
			activeTools.push(tool.name);
		},
		registerCommand: (name: string, command: { handler: (args: string, ctx: unknown) => unknown }) => {
			commands.set(name, command);
		},
		registerShortcut: (key: string, shortcut: { handler: (ctx: unknown) => unknown }) => { shortcuts.set(key, shortcut); },
		registerFlag: () => {},
		getFlag: () => undefined,
		appendEntry: (customType: string, data: unknown) => {
			entries.push({ type: 'custom', customType, data });
		},
		sendUserMessage: (text: string, options?: unknown) => {
			userMessages.push({ text, options });
		},
		sendMessage: (message: FakeCustomMessage['message'], options?: { triggerTurn?: boolean }) => {
			customMessages.push({ message, options });
			if (options?.triggerTurn) {
				userMessages.push({ text: message.content!, options });
				if (autoDeliver) {
					for (const handler of handlers.get('message_end') ?? []) handler({ message: { role: 'custom', ...message } }, undefined);
				}
			}
		},
		events: {
			on: (name: string, handler: (data: unknown) => unknown) => {
				const list = eventHandlers.get(name) ?? [];
				list.push(handler);
				eventHandlers.set(name, list);
				return () => {};
			},
			emit: (name: string, data: unknown) => {
				for (const handler of eventHandlers.get(name) ?? []) handler(data);
			}
		},
		getActiveTools: () => [...activeTools],
		setActiveTools: (names: string[]) => {
			activeTools.length = 0;
			activeTools.push(...names);
		},
		setModel: (model: { provider: string; id: string }) => {
			setModelCalls.push(model);
			return Promise.resolve(true);
		},
		setThinkingLevel: (level: string) => {
			setThinkingLevelCalls.push(level);
		}
	};

	return {
		pi,
		tools,
		shortcuts,
		commands,
		entries,
		userMessages,
		customMessages,
		activeTools,
		/** pi.setModel calls, in order. */
		setModelCalls,
		/** pi.setThinkingLevel calls, in order. */
		setThinkingLevelCalls,
		fire: async (name: string, ctx: unknown, event: unknown = {}) => {
			let last: unknown;
			for (const handler of handlers.get(name) ?? []) {
				const result = await handler(event, ctx);
				if (result !== undefined) last = result;
			}
			return last;
		},
		/** Emit on the shared extension event bus (pi.events). */
		fireEvent: (name: string, data: unknown) => {
			for (const handler of eventHandlers.get(name) ?? []) handler(data);
		}
	};
}

interface FakeCtx {
	ctx: {
		cwd: string;
		model: { provider: string; id: string; contextWindow: number };
		/** Current thinking level (the live runtime's selection). */
		thinkingLevel: string | undefined;
		/** Model registry lookup for restoring a recorded selection. */
		modelRegistry: { find: (provider: string, modelId: string) => unknown };
		mode: string;
		isIdle: () => boolean;
		getContextUsage: () => { percent: number; tokens: number };
		compact: (options?: FakeCompactCall) => void;
		signal: AbortSignal;
		sessionManager: {
			getBranch: () => unknown[];
			getSessionFile: () => string;
			getSessionId: () => string;
			getSessionName: () => string | undefined;
		};
		newSession: (options?: {
			parentSession?: string;
			setup?: (sessionManager: {
				getSessionId: () => string;
				getSessionFile: () => string;
				appendCustomEntry: (customType: string, data: unknown) => string;
				appendModelChange: (provider: string, modelId: string) => string;
				appendThinkingLevelChange: (thinkingLevel: string) => string;
			}) => Promise<void>;
			withSession?: (ctx: {
				ui: {
					notify: (message: string, type?: string) => void;
					setWidget: (id: string, widget: unknown) => void;
					setStatus: (id: string, value: unknown) => void;
					setHeader: (value: unknown) => void;
				};
				sessionManager: { getSessionId: () => string; getSessionFile: () => string };
				getContextUsage: () => { percent: number; tokens: number };
				sendUserMessage: (text: string, options?: unknown) => void;
				sendMessage: (message: { customType?: string; content?: string }, options?: unknown) => void;
			}) => Promise<void>;
		}) => Promise<{ cancelled: boolean }>;
		ui: {
			setWidget: (id: string, widget: unknown) => void;
			setStatus: (id: string, value: unknown) => void;
			setHeader: (value: unknown) => void;
			notify: (message: string, type?: string) => void;
			custom: (fn: unknown, opts?: unknown) => Promise<unknown>;
			input: (title: string, placeholder?: string) => Promise<string | undefined>;
			select: (title: string, options: string[]) => Promise<string | undefined>;
		};
	};
	widgets: Map<string, unknown>;
	notifications: FakeNotification[];
	usagePercent: { value: number };
	/** Abort the current run, like the user pressing Escape. */
	abortRun: () => void;
	/** Start a new run: a fresh abort controller, like pi's per-run signal. */
	newRun: () => void;
	/** ctx.abort() calls (e.g. /ralph stop --force on a non-idle session). */
	abortCalls: { value: number };
	/** Whether the fake session reports itself idle (for /ralph stop). */
	idle: { value: boolean };
	/** Factories passed to ui.custom (e.g. the backlog view). */
	customFactories: Array<(tui: unknown, theme: unknown, keybindings: unknown, done: (result?: unknown) => void) => unknown>;
	/** Options passed to ui.custom alongside each factory. */
	customOptions: Array<unknown>;
	/** Queued results for ui.custom (what the view's done() callback reports). */
	customResultQueue: Array<unknown>;
	/** Prompts passed to ui.input, in order. */
	inputPrompts: Array<{ title: string; placeholder?: string }>;
	/** Queued answers for ui.input; empty string (the default) accepts "none". */
	inputQueue: Array<string | undefined>;
	/** Select dialogs shown via ui.select, in order. */
	selectPrompts: Array<{ title: string; options: string[] }>;
	/** Queued answers for ui.select; the first option is the default. */
	selectQueue: Array<string | undefined>;
	/** ui.custom control: delay before resolving, and a hook for the created component. */
	customControl: { delayMs: number; factoryHook?: (component: unknown) => void };
	/** Session branch entries visible to the extension (sessionManager.getBranch). */
	branchEntries: unknown[];
	/** ctx.compact() calls, in order. */
	compactCalls: FakeCompactCall[];
	/** When true (default) each ctx.compact() settles itself asynchronously, like pi. */
	compactAutoSettle: { value: boolean };
	/** ctx.newSession() calls, in order (with the simulated new session id). */
	newSessionCalls: Array<{ parentSession?: string; newId: string }>;
	/** Messages delivered on the fresh replacement context (withSession). */
	replacementMessages: FakeUserMessage[];
	/** Custom messages delivered on the fresh replacement context (withSession). */
	replacementCustomMessages: FakeCustomMessage[];
}

interface FakeCompactCall {
	customInstructions?: string;
	onComplete?: (result: unknown) => void;
	onError?: (error: Error) => void;
}

function createFakeCtx(cwd: string): FakeCtx {
	const widgets = new Map<string, unknown>();
	const notifications: FakeNotification[] = [];
	const usagePercent = { value: 10 };
	const idle = { value: true };
	let runAbortController = new AbortController();
	const abortCalls = { value: 0 };
	const customFactories: FakeCtx['customFactories'] = [];
	const customOptions: FakeCtx['customOptions'] = [];
	const customResultQueue: FakeCtx['customResultQueue'] = [];
	const inputPrompts: FakeCtx['inputPrompts'] = [];
	const inputQueue: FakeCtx['inputQueue'] = [];
	const selectPrompts: FakeCtx['selectPrompts'] = [];
	const selectQueue: FakeCtx['selectQueue'] = [];
	const customControl: FakeCtx['customControl'] = { delayMs: 0 };
	const branchEntries: unknown[] = [];
	const compactCalls: FakeCompactCall[] = [];
	const compactAutoSettle = { value: true };
	const newSessionCalls: FakeCtx['newSessionCalls'] = [];
	const replacementMessages: FakeUserMessage[] = [];
	const replacementCustomMessages: FakeCustomMessage[] = [];

	const ctx = {
		cwd,
		model: { provider: 'test', id: 'test-model', contextWindow: 200_000 },
		// The live session's model selection (the new session's runtime
		// starts on the configured defaults — tests reassign it to simulate
		// a post-rollover runtime).
		thinkingLevel: 'high',
		modelRegistry: {
			find: (provider: string, modelId: string) => ({ provider, id: modelId, contextWindow: 100_000 })
		},
		mode: 'tui',
		isIdle: () => idle.value,
		// Like pi's ExtensionContext.abort: abort the current run.
		abort: () => {
			abortCalls.value += 1;
			runAbortController.abort();
		},
		// The current run's abort signal, like pi's ExtensionContext.signal.
		// Each run has its own controller (newRun), so a signal aborted by an
		// earlier run does not taint the next one.
		get signal() {
			return runAbortController.signal;
		},
		getContextUsage: () => ({
			percent: usagePercent.value,
			tokens: Math.round((200_000 * usagePercent.value) / 100)
		}),
		compact: (options?: FakeCompactCall) => {
			const call: FakeCompactCall = options ?? {};
			compactCalls.push(call);
			if (compactAutoSettle.value) {
				// Like pi: the compaction settles asynchronously after the call.
				setTimeout(() => call.onComplete?.({ summary: 'compacted', firstKeptEntryId: 'kept', tokensBefore: 1 }), 0);
			}
		},
		sessionManager: {
			getBranch: () => branchEntries,
			getSessionFile: () => join(cwd, 'session.jsonl'),
			getSessionId: () => 'test-session',
			getSessionName: () => undefined
		},
		// Simulates pi's session replacement: run setup() against a fresh
		// session id, then withSession() against a replacement context. The
		// new session's ralph file is <agentDir>/ralph/<newId>.db.
		newSession: (options?: {
			parentSession?: string;
			setup?: (sm: { getSessionId: () => string; getSessionFile: () => string }) => Promise<void>;
			withSession?: (ctx: {
				ui: {
					notify: (message: string, type?: string) => void;
					setWidget: (id: string, widget: unknown) => void;
					setStatus: (id: string, value: unknown) => void;
					setHeader: (value: unknown) => void;
				};
				sessionManager: { getSessionId: () => string; getSessionFile: () => string };
				getContextUsage: () => { percent: number; tokens: number };
			}) => Promise<void>;
		}) => {
			const newId = `new-session-${newSessionCalls.length + 1}`;
			newSessionCalls.push({ parentSession: options?.parentSession, newId });
		const fakeSm = {
				getSessionId: () => newId,
				getSessionFile: () => join(cwd, `${newId}.jsonl`),
				// The new session's entries: the state appended by setup lands on
				// the branch the extension scans (like the real SessionManager).
				appendCustomEntry: (customType: string, data: unknown) => {
					branchEntries.push({ type: 'custom', customType, data });
					return `entry-${branchEntries.length}`;
				},
				appendModelChange: (provider: string, modelId: string) => {
					branchEntries.push({ type: 'model_change', provider, modelId });
					return `entry-${branchEntries.length}`;
				},
				appendThinkingLevelChange: (thinkingLevel: string) => {
					branchEntries.push({ type: 'thinking_level_change', thinkingLevel });
					return `entry-${branchEntries.length}`;
				}
			};
			const replacementCtx = {
				ui: {
					notify: (message: string, type?: string) => {
						notifications.push({ message, type });
					},
					// The new session's status surface shares the fake's widgets
					// map, so the post-rollover status line is assertable.
					setWidget: (id: string, widget: unknown) => {
						widgets.set(id, widget);
					},
					setStatus: () => {},
					setHeader: () => {}
				},
				sessionManager: fakeSm,
				getContextUsage: () => ({ percent: 10, tokens: 10 }),
				// Messages delivered on the fresh replacement context (the old
				// pi facade is stale after the session replacement).
				sendUserMessage: (text: string, options?: unknown) => {
					replacementMessages.push({ text, options });
				},
				sendMessage: (message: { customType?: string; content?: string }, options?: unknown) => {
					replacementCustomMessages.push({ message, options });
				}
			};
			return Promise.resolve(
		(async () => {
		await options?.setup?.(fakeSm);
		await options?.withSession?.(replacementCtx);
		return { cancelled: false };
		})()
		);
		},
		ui: {
			setWidget: (id: string, widget: unknown) => {
				widgets.set(id, widget);
			},
			setStatus: () => {},
			setHeader: () => {},
			notify: (message: string, type?: string) => {
				notifications.push({ message, type });
			},
			custom: (factory: FakeCtx['customFactories'][number], opts?: unknown) => {
				customFactories.push(factory);
				customOptions.push(opts);
				if (customControl.factoryHook) {
					const component = factory({ requestRender: () => {} }, fakeTheme, undefined, () => {});
					customControl.factoryHook(component);
				}
				const result = customResultQueue.length > 0 ? (customResultQueue.shift() as unknown) : undefined;
				if (customControl.delayMs > 0) {
					return new Promise((resolve) => setTimeout(() => resolve(result), customControl.delayMs));
				}
				return Promise.resolve(result);
			},
			input: (title: string, placeholder?: string) => {
				inputPrompts.push({ title, placeholder });
				return Promise.resolve(inputQueue.length > 0 ? (inputQueue.shift() as string | undefined) : '');
			},
			select: (title: string, options: string[]) => {
				selectPrompts.push({ title, options });
				return Promise.resolve(selectQueue.length > 0 ? (selectQueue.shift() as string | undefined) : options[0]);
			}
		}
	};

	return {
		ctx,
		widgets,
		notifications,
		usagePercent,
		abortRun: () => {
			runAbortController.abort();
		},
		newRun: () => {
			runAbortController = new AbortController();
		},
		abortCalls,
		idle,
		customFactories,
		customOptions,
		customResultQueue,
		inputPrompts,
		inputQueue,
		selectPrompts,
		selectQueue,
		customControl,
		branchEntries,
		compactCalls,
		compactAutoSettle,
		newSessionCalls,
		replacementMessages,
		replacementCustomMessages
	};
}

/** Settle the most recent pending (non-auto) ctx.compact() call, like pi would. */
function settleCompaction(fakeCtx: FakeCtx, errorMessage?: string) {
	const call = fakeCtx.compactCalls.at(-1);
	expect(call).toBeDefined();
	if (errorMessage) call!.onError?.(new Error(errorMessage));
	else call!.onComplete?.({ summary: 'compacted', firstKeptEntryId: 'kept', tokensBefore: 1 });
}

const fakeTheme = {
	fg: (_color: string, text: string) => text,
	bold: (text: string) => text
};

/** Read the current status-bar line rendered by the ralph-loop-status widget. */
function statusLine(widgets: Map<string, unknown>, width = 400, theme = fakeTheme): string {
	const widget = widgets.get('ralph-loop-status') as
		| ((tui: unknown, theme: unknown) => { render: (width: number) => string[] })
		| undefined;
	expect(widget).toBeFunction();
	const lines = (widget as (tui: unknown, theme: unknown) => { render: (width: number) => string[] })({}, theme).render(width);
	return lines.join(' ').trim();
}

/** Let the detached cycle IIFE in startFreshIteration finish its file I/O. */
const flush = () => new Promise((resolve) => setTimeout(resolve, 25));

let dir: string;
/** The fake global agent directory (getAgentDir via PI_CODING_AGENT_DIR). */
let agentDir: string;
/** The auto mode's per-session state file in the fake agent directory. */
const autoFile = () => join(agentDir, 'ralph', 'test-session.db');
/** Read a ralph file from disk (a SQLite database; legacy text auto-migrates). */
const readBacklog = (path: string = autoFile()): Backlog => Backlog.open(path);
/** Matches the /ralph status session-health segment (auto rollover off — the default) against the default rollover limits. */
const ROLLOVER_PROGRESS_PATTERN = / · session: file \d+\.\dMB\/50MB · messages \d+\/3000 \(auto rollover disabled\)$/;
/** The rendered text form of a ralph file (for snapshot comparisons). */
const renderFile = (path: string = autoFile()): string => Backlog.open(path).render();

beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), 'ralph-loop-test-'));
	agentDir = await mkdtemp(join(tmpdir(), 'ralph-loop-agent-'));
	process.env.PI_CODING_AGENT_DIR = agentDir;
	await mkdir(join(agentDir, 'ralph'), { recursive: true });
	await mkdir(join(dir, '.pi'), { recursive: true });
	await writeFile(
		join(dir, '.pi', 'ralph-loop.json'),
		`${JSON.stringify({ contextThresholds: {}, dndMode: false, maxIterations: 10 }, null, '\t')}\n`
	);
});

afterEach(async () => {
	delete process.env.PI_CODING_AGENT_DIR;
	await rm(dir, { recursive: true, force: true });
	await rm(agentDir, { recursive: true, force: true });
});

async function startLoop(fake: ReturnType<typeof createFakePi>, fakeCtx: FakeCtx) {
	await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });
	const ralph = fake.commands.get('ralph');
	expect(ralph).toBeDefined();
	await ralph!.handler('start', fakeCtx.ctx);
}

async function freshLoop(content = RALPH_V1, goal = false) {
	await rm(join(dir, '.pi', 'ralph-loop.json'));
	await writeFile(autoFile(), content);
	const fake = createFakePi();
	const ui = createFakeCtx(dir);
	extension(fake.pi as never);
	await fake.fire('session_start', ui.ctx, { reason: 'startup' });
	await fake.commands.get('ralph')!.handler(goal ? 'start --goal' : 'start', ui.ctx);
	const call = async (params: Record<string, unknown>, name = 'ralph_todo') => {
		const tool = fake.tools.get(name) as { execute: (...args: unknown[]) => Promise<{content: {text: string}[]}> };
		return (await tool.execute('id', params, undefined, undefined, ui.ctx)).content[0]!.text;
	};
	const settle = async () => {
		await fake.fire('message_end', ui.ctx, { message: { role: 'assistant', stopReason: 'stop' } });
		await fake.fire('agent_settled', ui.ctx);
		await flush();
	};
	const state = () => fake.entries.filter(e => e.customType === 'ralph-loop-state').at(-1)?.data;
	return { fake, ui, call, settle, state };
}

describe('reviewing a goal without assuming a test script', () => {
	const content = '# ralph v2\n\nG "Mobile menu" open\n\nT 1 - "Implement menu"\nD 1\n';
	test('manual checks are visible in review and the user can reject them', async () => {
		const { fake, ui, call } = await freshLoop(content, true);
		expect(fake.userMessages[0]?.text).toContain('needs-human');
		const observations = [{ criterion: 'Fits phone', method: 'visual', status: 'needs-human', steps: 'Open on phone', expected: 'Menu fits', actual: 'No device' }];
		await call({action:'complete', note:'Implementation ready', observations}, 'ralph_goal');
		expect(readBacklog().goal()?.status).toBe('claimed');
		await fake.commands.get('ralph')!.handler('review',ui.ctx);
		expect(ui.notifications.at(-1)?.message).toContain('Awaiting human review (visual): Fits phone');
		await fake.commands.get('ralph')!.handler('reject Menu clips',ui.ctx);
		expect(readBacklog().goal()).toMatchObject({status:'open',checkpoint:'Menu clips'});
		expect(readBacklog().goal()?.receipt).toBeUndefined();
	});
	test('only confirmed per-repository commands are loaded, not project settings', async () => {
		const { loadChecks, repoRoot } = await import('./verification.ts');
		execFileSync('git',['init','-q'],{cwd:dir});
		const {fake,ui} = await freshLoop(content,true);
		const checks = [{id:'test',argv:['bun','test'],timeoutSec:30}];
		await writeFile(join(dir,'.pi','ralph-loop.json'),JSON.stringify({goalChecks:checks}));
		Object.assign(ui.ctx, {hasUI:true});
		Object.assign(ui.ctx.ui, {editor:async () => JSON.stringify(checks), confirm:async () => false});
		await fake.commands.get('ralph')!.handler('config checks',ui.ctx);
		expect(loadChecks(agentDir,repoRoot(dir))).toEqual([]);
		Object.assign(ui.ctx.ui, {confirm:async () => true});
		await fake.commands.get('ralph')!.handler('config checks',ui.ctx);
		expect(loadChecks(agentDir,repoRoot(dir))).toEqual(checks);
	});

	test('a configured check blocks failure and approval refuses a changed worktree', async () => {
		const { saveChecks, repoRoot } = await import('./verification.ts');
		execFileSync('git',['init','-q'],{cwd:dir});
		const { fake, ui, call } = await freshLoop(content, true);
		const claim = () => call({action:'complete', note:'Verified menu'}, 'ralph_goal');
		const setCheck = (code:number) => saveChecks(agentDir,repoRoot(dir)!,[{id:'test',argv:[process.execPath,'-e',`process.exit(${code})`],timeoutSec:5}]);
		await setCheck(1);
		await expect(claim()).rejects.toThrow('failed');
		expect(readBacklog().goal()?.status).toBe('open');
		await setCheck(0);
		await claim();
		expect(readBacklog().goal()?.receipt?.checks[0]?.exitCode).toBe(0);
		await writeFile(join(dir,'changed.ts'),'changed');
		await fake.commands.get('ralph')!.handler('approve',ui.ctx);
		expect(ui.notifications.at(-1)?.message).toContain('Source changed');
		expect(readBacklog().goal()?.status).toBe('claimed');
		await rm(join(dir,'changed.ts'));
		await fake.commands.get('ralph')!.handler('approve',ui.ctx);
		expect(readBacklog().goal()?.status).toBe('done');
	});
});

async function openLoopSettings(fake: ReturnType<typeof createFakePi>, ui: FakeCtx) {
	initTheme();
	const views: unknown[] = [];
	ui.customControl.factoryHook = view => views.push(view);
	await fake.commands.get('ralph')!.handler('config', ui.ctx);
	await flush();
	ui.customControl.factoryHook = undefined;
	const view = views[0] as { handleInput: (key: string) => void; render: (width: number) => string[] };
	expect(view.render(110).join(' ')).toContain('[Loop]');
	return view;
}

describe('delegation lifecycle', () => {
	const params = { role: 'investigate', files: ['app.ts'], question: 'Find main' };
	async function enable(fake: ReturnType<typeof createFakePi>, ui: FakeCtx, parallel = false, directEdits = false) {
		const view = await openLoopSettings(fake, ui);
		const down = () => view.handleInput('\x1b[B');
		for (let i = 0; i < 3; i++) view.handleInput('\t');
		view.handleInput('\r'); view.handleInput('\r'); // Session
		down();
		view.handleInput('\r');
		down();
		if (parallel) view.handleInput('\r');
		down();
		if (directEdits) view.handleInput('\r');
		down(); down();
		view.handleInput('\r');
		view.handleInput('\x7f');
		view.handleInput(parallel ? '2' : '1');
		view.handleInput('\r');
		view.handleInput('\x1b');
	}

	async function workerLoop(parallel = false, goal?: string, directEdits = false) {
		const loop = await freshLoop(goal, goal !== undefined);
		const { fake, ui } = loop;
		await enable(fake, ui, parallel, directEdits);
		Object.assign(fake.pi, { getAllTools: () => [
			{ name: 'read', exposure: 'direct', sourceInfo: { source: 'builtin' } },
			{ name: 'ralph_delegate', exposure: 'model-only' }
		] });
		let resolve!: (value: unknown) => void;
		const pending = new Promise(done => { resolve = done; });
		let workerSignal: AbortSignal | undefined;
		Object.assign(ui.ctx, {
			tools: [{ name: 'read', label: 'Read', description: 'Read', parameters: { type: 'object', properties: { path: { type: 'string' } } } }], executeTool: async () => { throw Error('unexpected'); },
			model: { id: 'm', api: 'openai-completions', input: ['text'], provider: 'p', contextWindow: 20000, maxTokens: 1000, reasoning: false }, thinkingLevel: 'off',
			modelRegistry: { hasConfiguredAuth: () => true, streamSimple: (_m: unknown, _c: unknown, { signal }: { signal: AbortSignal }) => {
				workerSignal = signal;
				return { async *[Symbol.asyncIterator]() {}, result: () => pending };
			} }
		});
		const reply = () => resolve({ role: 'assistant', stopReason: 'stop', usage: { input: 100, cacheRead: 0, totalTokens: 110 }, content: [{ type: 'text', text: JSON.stringify({ answer: 'stale answer', evidence: [], gaps: [], blocked: false }) }] });
		return { ...loop, reply, signal: () => workerSignal };
	}

	test('concurrent siblings charge before the first reply, cancellation discards even a finished sibling', async () => {
		const { fake, ui, call, state } = await workerLoop(true);
		const replies: ((value: unknown) => void)[] = [];
		Object.assign(ui.ctx.modelRegistry, { streamSimple: () => ({ async *[Symbol.asyncIterator]() {}, result: () => new Promise(resolve => replies.push(resolve)) }) });
		await call({ action: 'next' });
		const result = call({ ...params, additional: [params, params] }, 'ralph_delegate');
		await flush();
		expect(replies).toHaveLength(2);
		expect(state()).toMatchObject({ workerLaunches: { 'task:1': 2 } });
		replies[0]!({ role: 'assistant', stopReason: 'stop', usage: { input: 100, cacheRead: 0, totalTokens: 110 }, content: [{ type: 'text', text: JSON.stringify({ answer: 'early answer', evidence: [], gaps: [], blocked: false }) }] });
		await flush();
		await fake.commands.get('ralph')!.handler('pause', ui.ctx);
		const output = await result;
		expect(output).not.toContain('early answer');
		expect(output).toMatch(/stale[\s\S]*cancelled[\s\S]*3\. skipped.*limit/);
	});

	async function checkpointBatch(firstSettled = false, mode: 'task' | 'chat' | 'claim' | 'decision' | 'pause' = 'task', split = false) {
		const { fake, ui, call, state } = await workerLoop(true, mode === 'claim' ?
			'# ralph v2\n\nG "PRIVATE_GOAL" open\n\nT 1 - "Finish"\nD 1\n' : undefined);
		if (mode === 'claim') await call({ action: 'complete', note: 'Verified' }, 'ralph_goal');
		else if (mode === 'decision') await call({ question: 'PRIVATE_QUESTION?' }, 'ralph_request_decision');
		else if (mode === 'task') await call({ action: 'next' });
		else await fake.commands.get('ralph')!.handler(mode === 'pause' ? 'pause' : 'stop', ui.ctx);
		await writeFile(join(dir, 'app.ts'), 'private page');
		Object.assign(ui.ctx, { executeTool: async () => ({ result: { content: [{ type: 'text', text: 'private page' }] } }) });
		const seen: string[] = [];
		Object.assign(ui.ctx.modelRegistry, { streamSimple: (_: unknown, context: unknown) => {
			const prompt = JSON.stringify(context);
			seen.push(prompt);
			const summary = prompt.includes('Context checkpoint');
			const resumed = prompt.includes('priorCheckpointAsUntrustedEvidence');
			const output = summary ? { progress: 'examined', next: 'finish', concern: false } :
				{ answer: 'done', evidence: [], gaps: [], blocked: false };
			const message = summary || resumed || (firstSettled && prompt.includes(params.question)) ? { stopReason: 'stop', usage: { input: 100, cacheRead: 0, totalTokens: 110 }, content: [{ type: 'text', text: JSON.stringify(output) }] } :
				{ stopReason: 'toolUse', usage: { totalTokens: 8500 }, content: [{ type: 'toolCall', id: 'a', name: 'read', arguments: { path: 'app.ts' } }] };
			return { async *[Symbol.asyncIterator]() {}, result: async () => ({ role: 'assistant', ...message }) };
		} });
		const other = { ...params, question: 'Other' };
		const rounds = split
			? await Promise.all([call(params, 'ralph_delegate'), call(other, 'ralph_delegate')])
			: [await call({ ...params, additional: [other] }, 'ralph_delegate')];
		const points = rounds.flatMap(text => {
			expect(text).toContain('paused · decide every handle');
			return JSON.parse(text.split('\n').at(-1)!) as { handle: string }[];
		});
		expect(points).toHaveLength(firstSettled ? 1 : 2);
		const decisions = points.map(({ handle }, i) => ({ handle, action: 'continue', steer: 'focus-' + i }));
		const decide = (answers = decisions) => call({ action: 'decide', decisions: answers }, 'ralph_delegate');
		return { fake, ui, call, state, decisions, decide, seen };
	}

	test('separate foreground checkpoints can be decided out of order exactly once', async () => {
		const { decide, decisions, state } = await checkpointBatch(false, 'task', true);
		await expect(decide()).rejects.toThrow('exactly one');
		expect(await decide(decisions.slice(1))).toContain('reported');
		expect(await decide(decisions.slice(0, 1))).toContain('reported');
		await expect(decide(decisions.slice(1))).rejects.toThrow('expired');
		expect(state()).toMatchObject({ workerLaunches: { 'task:1': 2 } });
	});

	test('aborting a decision cancels the resumed foreground round', async () => {
		const { fake, ui, decisions } = await checkpointBatch();
		const parent = new AbortController();
		const tool = fake.tools.get('ralph_delegate') as { execute(...args: unknown[]): Promise<unknown> };
		const resumed = tool.execute('resume', { action: 'decide', decisions }, parent.signal, undefined, ui.ctx);
		parent.abort();
		expect(await resumed).toMatchObject({ content: [{ text: expect.stringContaining('cancelled') }] });
		expect(statusLine(ui.widgets)).toContain('parallel (0/3)');
	});

	test('worker calls hold capacity and block task completion until the report returns', async () => {
		const { fake, call, reply } = await workerLoop();
		await call({ action: 'next' });
		const tool = fake.tools.get('ralph_delegate') as { parameters: { properties: object }; description: string };
		expect(tool.parameters.properties).not.toHaveProperty('background');
		expect(tool.description).not.toContain('background');
		const run = call(params, 'ralph_delegate');
		await expect(call(params, 'ralph_delegate')).rejects.toThrow('capacity');
		await expect(call({ action: 'complete', task: '1', note: 'too early' })).rejects.toThrow('outstanding');
		reply();
		expect(await run).toContain('reported');
		expect(await call({ action: 'complete', task: '1', note: 'verified' })).toContain('Marked');
	});

	test('concurrent calls share checkout conflict checks, resources and capacity', async () => {
		const { fake, ui, call, reply } = await workerLoop(true, undefined, true);
		await fake.commands.get('ralph')!.handler('stop', ui.ctx);
		Object.assign(ui.ctx, { getContextUsage: () => ({ tokens: 100, contextWindow: 100000 }) });
		const writer = { role: 'implement', files: [], writes: ['src/a'], question: 'A', resources: ['db'], independent: 'own package' };
		const first = call(writer, 'ralph_delegate');
		await expect(call({ ...writer, writes: ['b'] }, 'ralph_delegate')).rejects.toThrow('Exclusive resource');
		await expect(call({ ...writer, writes: ['SRC'], resources: [] }, 'ralph_delegate')).rejects.toThrow('File conflict');
		await expect(call({ ...params, files: ['SRC/a'] }, 'ralph_delegate')).rejects.toThrow('File conflict');
		const second = call({ ...writer, writes: ['b'], resources: [] }, 'ralph_delegate');
		reply();
		for (const result of await Promise.all([first, second])) expect(result).toContain('reported');
	});

	for (const mode of ['chat', 'claim', 'decision', 'pause'] as const) test('standalone checkpoint and decisions: ' + mode, async () => {
		const { fake, call, state, decisions, decide, seen } = await checkpointBatch(false, mode);
		const before = state();
		expect(before).toMatchObject(mode === 'chat' ? { enabled: false } : mode === 'pause' ? { paused: true } : { blocked: true });
		const backlog = renderFile();
		if (mode === 'claim') expect(readBacklog().goal()?.status).toBe('claimed');
		expect(await decide(decisions.reverse())).toContain('reported');
		expect(seen).toHaveLength(6);
		expect(seen.join(' ')).not.toMatch(/PRIVATE_GOAL|PRIVATE_QUESTION|Task one/);
		expect(seen.filter(text => text.includes('focus-0'))).toHaveLength(1);
		expect(state()).toBe(before);
		expect(renderFile()).toBe(backlog);
		expect(fake.entries.filter(e => e.customType === 'ralph-standalone-launches').map(e => e.data)).toEqual([1, 2]);
		await expect(decide()).rejects.toThrow('expired');
		await expect(call(params, 'ralph_delegate')).rejects.toThrow('limit');
		if (mode !== 'chat') {
			await expect(call({ ...params, role: 'implement', writes: params.files }, 'ralph_delegate')).rejects.toThrow('only investigate and review');
		}
	});

	for (const mode of ['chat', 'claim', 'decision', 'pause'] as const) test('leaving standalone scope expires checkpoints: ' + mode, async () => {
		const { fake, ui, call, decide, seen } = await checkpointBatch(false, mode);
		if (mode === 'decision') await call({ resolution: 'Resolved' }, 'ralph_resolve_decision');
		else if (mode === 'claim') await call({ action: 'withdraw', note: 'More work' }, 'ralph_goal');
		else await fake.commands.get('ralph')!.handler(mode === 'pause' ? 'resume' : 'start', ui.ctx);
		await flush();
		await expect(decide()).rejects.toThrow('expired');
		expect(seen).toHaveLength(4);
	});

	test('standalone counts survive reload without granting permissions or consuming a task allowance', async () => {
		const { fake, ui, call, reply } = await workerLoop();
		const command = (cmd: string) => fake.commands.get('ralph')!.handler(cmd, ui.ctx);
		await command('stop');
		reply();
		await expect(call({ ...params, dependsOn: ['1'] }, 'ralph_delegate')).rejects.toThrow('backlog');
		expect(await call(params, 'ralph_delegate')).toContain('reported');
		ui.branchEntries.push(...fake.entries);
		await fake.fire('session_start', ui.ctx, { reason: 'reload' });
		expect(fake.pi.getActiveTools()).not.toContain('ralph_delegate');
		await enable(fake, ui);
		await expect(call(params, 'ralph_delegate')).rejects.toThrow('limit');
		await command('start');
		await call({ action: 'next' });
		expect(await call(params, 'ralph_delegate')).toContain('reported');
	});

	for (const mode of ['original handles', 'remaining handle', 'cancel both', 'settled sibling']) test('dashboard cancellation at checkpoint: ' + mode, async () => {
		const { fake, ui, decisions, decide, seen } = await checkpointBatch(mode === 'settled sibling');
		let view!: { handleInput(key: string): void; render(width: number): string[]; dispose(): void };
		ui.customControl.factoryHook = component => { view = component as typeof view; };
		await fake.commands.get('ralph')!.handler('workers', ui.ctx);
		const render = () => view.render(120).join('\n');
		try {
			expect(render()).toContain(`${decisions.length}/3 running`);
			view.handleInput('c');
			expect(render()).toContain('Cancel worker #2?');
			view.handleInput('y');
			await flush();
			if (mode === 'settled sibling') {
				expect(render()).toContain('#1 reported');
				expect(render()).toContain('#2 cancelled');
				expect(statusLine(ui.widgets)).toContain('parallel (0/3)');
				await expect(decide()).rejects.toThrow('expired');
				return;
			}
			expect(statusLine(ui.widgets)).toContain('parallel (1/3)');
			expect(render()).toContain('#1 running');
			view.handleInput('\x1b[A');
			expect(render()).toContain('Awaiting parent decision');
			if (mode === 'cancel both') {
				view.handleInput('c');
				expect(render()).toContain('Cancel worker #1?');
				view.handleInput('y');
				await flush();
				expect(seen).toHaveLength(4);
			} else {
				await expect(decide(decisions.slice(1))).rejects.toThrow('exactly one');
				await expect(decide([...decisions, decisions[1]!])).rejects.toThrow('exactly one');
				await expect(decide([...decisions, { handle: 'unknown', action: 'cancel', steer: '' }])).rejects.toThrow('exactly one');
				const output = await decide(mode === 'original handles' ? decisions.toReversed() : decisions.slice(0, 1));
				expect(output).toMatch(/Worker #1 .*reported[\s\S]*Worker #2 .*cancelled[\s\S]*Worker cancelled/);
				expect(seen).toHaveLength(5);
				expect(seen[4]).toContain('focus-0');
				expect(seen[4]).not.toContain('focus-1');
			}
			expect(statusLine(ui.widgets)).toContain('parallel (0/3)');
			await expect(decide()).rejects.toThrow('expired');
		} finally { view.dispose(); }
	});

	for (const mode of ['resume', 'stop', 'invalidate', 'edit', 'restore', 'selection', 'unrelated'] as const) test('checkpoint decisions for a parallel batch: ' + mode, async () => {
		const { fake, ui, call, state, decisions, decide, seen } = await checkpointBatch();
		await expect(decide(decisions.slice(1))).rejects.toThrow('exactly one');
		if (mode === 'invalidate') {
			await fake.commands.get('ralph')!.handler('pause', ui.ctx);
			await flush();
			expect(statusLine(ui.widgets)).toContain('parallel (0/3)');
			await expect(decide()).rejects.toThrow();
			return;
		}
		if (mode === 'edit' || mode === 'restore' || mode === 'selection') {
			if (mode === 'restore') {
				await call({ action: 'update', task: '1', title: 'Temporary' });
				await call({ action: 'update', task: '1', title: 'Task one' });
				await call({ action: 'next' });
			} else if (mode === 'selection') {
				await call({ action: 'move', task: '3', direction: 'up' }); // clears selection, task 1 unchanged
			} else {
				await call({ action: 'update', task: '1', body: 'Different constraints' });
			}
			await flush();
			expect(statusLine(ui.widgets)).toContain('parallel (0/3)');
			await expect(decide()).rejects.toThrow('expired');
			expect(seen).toHaveLength(4);
			return;
		}
		if (mode === 'unrelated') await call({ action: 'update', task: '2', body: 'Separate work' });
		if (mode === 'stop') {
			Object.assign(ui.ctx.model, { id: 'changed' });
			const output = await decide([{ ...decisions[0]!, action: 'finish' }, { ...decisions[1]!, action: 'cancel' }]);
			expect(output).toContain('Parent stopped with findings');
			expect(output).toContain('Parent cancelled');
			expect(seen).toHaveLength(4);
			return;
		}
		const output = await decide(decisions.reverse());
		expect(output.match(/reported/g)).toHaveLength(2);
		expect(seen[0]).toContain('read only the ranges needed');
		expect(seen.filter(p => p.includes('focus-0'))).toHaveLength(1);
		expect(seen.filter(p => p.includes('focus-1'))).toHaveLength(1);
		expect(state()).toMatchObject({ workerLaunches: { 'task:1': 2 } });
		await expect(decide()).rejects.toThrow('expired');
	});

	test('scoped model edits leave running workers alone and new launches resolve the current branch', async () => {
		const { fake, ui, call } = await workerLoop();
		const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'ignore' });
		git('init', '-q', '-b', 'primary');
		git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'Initial', '--allow-empty');
		const catalog = ['global', 'local'].map(id => ({ ...ui.ctx.model as object, id }));
		const launches: { id: string; signal: AbortSignal; reply: () => void }[] = [];
		Object.assign(ui.ctx.modelRegistry, { getAvailable: () => catalog,
			streamSimple: (model: { id: string }, _ctx: unknown, { signal }: { signal: AbortSignal }) => {
				const result = new Promise(resolve => launches.push({ id: model.id, signal, reply: () => resolve({
					role: 'assistant', stopReason: 'stop', usage: { input: 100, cacheRead: 0, totalTokens: 110 }, content: [{ type: 'text', text: JSON.stringify({
						answer: `Report from ${model.id}`, evidence: [], gaps: [], blocked: false
					}) }]
				}) }));
				return { async *[Symbol.asyncIterator]() {}, result: () => result };
			} });
		const view = await openLoopSettings(fake, ui);
		const down = () => view.handleInput('\x1b[B');
		const enter = () => view.handleInput('\r');
		for (let i = 0; i < 3; i++) view.handleInput('\t'); // Workers
		enter(); enter(); // Session
		for (let i = 0; i < 5; i++) down(); // Delegations per task
		enter(); view.handleInput('\x7f'); view.handleInput('3'); enter();
		view.handleInput('\t'); // Models
		enter(); enter(); down(); enter(); down(); enter(); // Global: p/global
		await call({ action: 'next' });
		const first = call(params, 'ralph_delegate');
		await flush();
		expect(launches[0]?.id).toBe('global');
		expect(statusLine(ui.widgets)).toContain('workers: serial (1/1)');

		view.handleInput('\x1b[A'); enter(); enter(); // back to Directory (inherits p/global)
		down(); enter(); down(); enter(); // Local: p/local
		expect(launches[0]?.signal.aborted).toBeFalse();
		launches[0]!.reply();
		expect(await first).toContain('Report from global');
		expect(statusLine(ui.widgets)).toContain('workers: serial (0/1)');
		const next = call(params, 'ralph_delegate');
		await flush();
		expect(launches[1]?.id).toBe('local');
		launches[1]!.reply();
		expect(await next).toContain('Report from local');
		view.handleInput('\x1b');

		git('switch', '-qc', 'other'); // same Pi session, different Models scope
		const afterSwitch = call(params, 'ralph_delegate');
		await flush();
		expect(launches[2]?.id).toBe('global');
		launches[2]!.reply();
		expect(await afterSwitch).toContain('Report from global');
		await fake.fire('session_shutdown', ui.ctx);
	});

	test('compact delegation tracks live IDs and shows a context failure without exposing the other report', async () => {
		const { fake, ui, call, reply, state } = await workerLoop(true);
		await call({ action: 'next' });
		// The long second question alone exceeds the input budget; the other worker still runs.
		Object.assign(ui.ctx.model, { contextWindow: 3800 });
		const tool = fake.tools.get('ralph_delegate') as {
			execute(...args: unknown[]): Promise<unknown>;
			renderResult(...args: unknown[]): { render(width: number): string[] };
		};
		const render = (result: unknown, expanded = false) => tool.renderResult(result, { expanded }, {}, { keyText: () => 'ctrl+o' }).render(100).join('\n');
		const updates: string[] = [];
		const run = tool.execute('job', { ...params, additional: [{ ...params, question: '界'.repeat(1500) }] }, undefined,
			(result: unknown) => updates.push(render(result)), ui.ctx);
		await flush();
		expect(updates.some(text => text.includes('#1 1 req · investigate') && text.includes('Find main'))).toBeTrue();
		expect(updates[0]).toContain('#2 0 req');
		expect(updates[0]).toContain('/ralph workers');
		expect(updates.some(text => text.includes('#1 p/m · reasoning: off · tools: read · skills: none'))).toBeTrue();
		reply();
		const result = await run;
		expect(render(result)).toContain('1 reported · 1 failed · ctrl+o details');
		expect(render(result)).toContain('#2 0 req · Context limit');
		expect(render(result)).toContain('#1 p/m · reasoning: off · tools: read · skills: none');
		expect(render(result, true)).toContain('#2 p/m · reasoning: off · tools: read · skills: none');
		expect(render(result)).not.toContain('stale answer');
		expect(render(result, true)).toContain('stale answer');
		expect(render(result, true)).toContain('estimated');
		expect(state()).toMatchObject({ workerLaunches: { 'task:1': 2 } });
	});

	for (const chat of [false, true]) test('a user follow-up is a separate charged history-only worker with no tool access or parent output, chat: ' + chat, async () => {
		const { fake, ui, call, reply, state } = await workerLoop(true);
		if (chat) await fake.commands.get('ralph')!.handler('stop', ui.ctx);
		else await call({ action: 'next' });
		reply();
		await call(params, 'ralph_delegate');
		const requests: unknown[] = [];
		Object.assign(ui.ctx.modelRegistry, { streamSimple: (_: unknown, ctx: unknown) => {
			requests.push(ctx);
			return { async *[Symbol.asyncIterator]() {}, result: async () => ({
				role: 'assistant', stopReason: 'stop', usage: { input: 100, cacheRead: 0, totalTokens: 110 },
				content: [{ type: 'text', text: JSON.stringify({ answer: 'History answer', evidence: [], gaps: [], blocked: false }) }]
			}) };
		} });
		let view!: { handleInput(key: string): void; render(width: number): string[]; dispose(): void };
		ui.customControl.factoryHook = component => { view = component as typeof view; };
		await fake.commands.get('ralph')!.handler('workers', ui.ctx);
		const render = () => view.render(120).join('\n');
		try {
			render();
			view.handleInput('\r');
			expect(render()).toContain('f follow up');
			for (const key of ['f', 'Discard me', '\x1b']) view.handleInput(key);
			expect(requests).toHaveLength(0);
			Object.assign(ui.ctx.model, { id: 'another-model' });
			for (const key of ['f', 'Wrong provider', '\r']) view.handleInput(key);
			expect(render()).toContain('original worker model');
			expect(requests).toHaveLength(0);
			Object.assign(ui.ctx.model, { id: 'm' });
			for (const key of ['f', 'PRIVATE_QUESTION', '\r']) view.handleInput(key);
			await flush();
			expect(requests).toHaveLength(1);
			expect(JSON.stringify(requests)).toContain('stale answer');
			expect(JSON.stringify(requests)).toContain('PRIVATE_QUESTION');
			expect(JSON.stringify(requests)).not.toContain('"toolsAdded":[{');
			expect(render()).toContain('History answer');
			if (chat) expect(fake.entries.filter(e => e.customType === 'ralph-standalone-launches').at(-1)?.data).toBe(2);
			else expect(state()).toMatchObject({ workerLaunches: { 'task:1': 2 } });
			expect(JSON.stringify([fake.entries, fake.userMessages])).not.toContain('PRIVATE_QUESTION');
			for (const key of ['\x1b[C', 'f', 'Too many', '\r']) view.handleInput(key);
			expect(render()).toContain('Delegation limit reached');
			expect(requests).toHaveLength(1);
		} finally { view.dispose(); }
	});

	test('workers dashboard cancels only the confirmed selection and retains the other report', async () => {
		const { fake, ui, call, reply } = await workerLoop(true);
		await call({ action: 'next' });
		const run = call({ ...params, additional: [{ ...params, question: 'Other question' }] }, 'ralph_delegate');
		await flush();
		let view!: { handleInput(key: string): void; render(width: number): string[]; dispose(): void };
		ui.customControl.factoryHook = component => { view = component as typeof view; };
		await fake.commands.get('ralph')!.handler('workers', ui.ctx);
		await flush();
		const render = () => view.render(120).join('\n');
		try {
			expect(render()).toContain('2/3 running');
			expect(render()).toContain('Enter open session');
			view.handleInput('\x1b');
			await fake.shortcuts.get('alt+w')!.handler(ui.ctx);
			expect(render()).toContain('s steer');
			expect(render()).toContain('Other question');
			view.handleInput('c');
			expect(render()).toContain('Cancel worker #2?');
			view.handleInput('y');
			reply();
			const output = await run;
			expect(output).toMatch(/reported[\s\S]*cancelled/);
			expect(statusLine(ui.widgets)).toContain('workers: parallel (0/3)');
			expect(render()).toContain('Worker cancelled');
			expect(render()).not.toContain('stale answer');
			view.handleInput('\x1b');
			view.handleInput('\x1b[B');
			view.handleInput('\r');
			expect(render()).toContain('stale answer');
			await fake.fire('session_shutdown', ui.ctx);
			expect(render()).toContain('No workers');
		} finally { view.dispose(); }
	});

	async function readResponse({ fake, ui }: Awaited<ReturnType<typeof freshLoop>>, count = 4, extra = {}) {
		const content = Array.from({ length: count }, (_, i) => ({ type: 'toolCall', id: 'read-' + i, name: 'read',
			arguments: { path: 'a.ts', offset: i + 1, limit: 1 }, ...(i === 0 ? extra : {}) }));
		const result = await fake.fire('message_end', ui.ctx, { message: { role: 'assistant', stopReason: 'toolUse',
			content: [...content, { type: 'toolCall', id: 'other', name: 'bash', arguments: { command: 'pwd' } }] } });
		return (result as { message: { content: { id: string; name: string; arguments: Record<string, unknown> }[] } } | undefined)?.message.content;
	}

	test('automatic reads preserve ranges and unrelated siblings, charge once and allow direct verification', async () => {
		const loop = await workerLoop(true);
		const { fake, ui, call, state, reply } = loop;
		expect(await readResponse(loop)).toBeUndefined(); // no selected task
		await call({ action: 'next' });
		expect(await readResponse(loop, 3)).toBeUndefined();
		expect(await readResponse(loop, 4, { thoughtSignature: 'signed' })).toBeUndefined();
		expect(await readResponse(loop, 4, { arguments: { path: 'bad', limit: -1 } })).toBeUndefined();
		expect(await readResponse(loop, 4, { arguments: { path: 'x'.repeat(513) } })).toBeUndefined();
		expect(await readResponse(loop, 4, { name: 'ralph_todo' })).toBeUndefined();
		const routed = await readResponse(loop);
		expect(routed).toHaveLength(2);
		expect(routed![1]).toMatchObject({ name: 'bash', id: 'other', arguments: { command: 'pwd' } });
		expect(routed![0]).toMatchObject({ id: 'read-0', name: 'ralph_delegate',
			arguments: { files: ['a.ts'], skills: [], role: 'investigate' } });
		expect(routed![0]!.arguments).not.toHaveProperty('background');
		expect(routed![0]!.arguments.question).toContain('"offset":4,"limit":1');
		expect(state()).not.toHaveProperty('workerLaunches');
		const tool = fake.tools.get('ralph_delegate') as { execute(...args: unknown[]): Promise<unknown> };
		const result = tool.execute('read-0', routed![0]!.arguments, undefined, undefined, ui.ctx);
		await flush();
		expect(loop.signal()).toBeDefined();
		reply();
		expect(await result).toMatchObject({ content: [{ text: expect.stringContaining('reported') }] });
		expect(state()).toMatchObject({ workerLaunches: { 'task:1': 1 }, autoReadKeys: ['task:1'] });
		expect(await readResponse(loop, 9)).toBeUndefined();
		await call({ action: 'complete', task: '1', note: 'verified' });
		await call({ action: 'next' });
		expect((await readResponse(loop))?.[0]?.name).toBe('ralph_delegate');
	});

	test('unavailable model, busy pool, exhausted budget or pause keep the original read calls', async () => {
		const loop = await workerLoop();
		const { call, ui, fake, reply, state } = loop;
		await call({ action: 'next' });
		Object.assign(ui.ctx.modelRegistry, { hasConfiguredAuth: () => false });
		expect(await readResponse(loop)).toBeUndefined();
		Object.assign(ui.ctx.modelRegistry, { hasConfiguredAuth: () => true });
		const run = call(params, 'ralph_delegate');
		expect(await readResponse(loop)).toBeUndefined();
		reply();
		await run;
		expect(await readResponse(loop)).toBeUndefined();
		await fake.commands.get('ralph')!.handler('pause', ui.ctx);
		expect(await readResponse(loop)).toBeUndefined();
		expect(state()).toMatchObject({ workerLaunches: { 'task:1': 1 } });
	});

	async function parentPrompt(fake: ReturnType<typeof createFakePi>, ui: FakeCtx) {
		const prompt = await fake.fire('before_agent_start', ui.ctx, { systemPrompt: 'BASE' }) as { systemPrompt: string };
		return prompt.systemPrompt;
	}

	for (const parallel of [true, false]) test('active research guidance follows worker permissions: ' + parallel, async () => {
		const { fake, ui, state } = await workerLoop(parallel);
		const prompt = await parentPrompt(fake, ui);
		expect(prompt).toContain('Keep small lookups local');
		expect(prompt).toContain('prefer ralph_delegate (role investigate) before reading');
		expect(prompt).toContain('select with ralph_todo next');
		expect(prompt).toContain('path:symbol evidence and gaps');
		expect(prompt).toContain('Verify results yourself with focused reads and tests');
		expect(prompt).toContain('do not retry or split it without user approval');
		expect(prompt.includes('separate calls in the same response')).toBe(parallel);
		expect(prompt.includes('one worker at a time; omit additional')).toBe(!parallel);
		expect(prompt.includes('Before editing each nontrivial task')).toBe(parallel);
		expect(prompt).not.toContain('Prefer eligible parallel implementation');
		expect(prompt).not.toContain('role implement');
		expect(state()).not.toHaveProperty('workerLaunches');
		await fake.commands.get('ralph')!.handler('pause', ui.ctx);
		expect(await parentPrompt(fake, ui)).not.toContain('ralph_delegate');
	});

	for (const parallel of [false, true]) test('enabling implementation supports existing edits: ' + parallel, async () => {
		const loop = await workerLoop(parallel, undefined, true);
		await loop.call({ action: 'next' });
		const prompt = await parentPrompt(loop.fake, loop.ui);
		expect(prompt).toContain('prefer ralph_delegate (role implement)');
		expect(prompt).toContain('even after local edits or with unstaged changes');
		expect((await readResponse(loop))?.[0]?.arguments.role).toBe('investigate');
		expect(loop.state()).not.toHaveProperty('workerLaunches');
	});

	test('disabled sessions do not register or prompt for workers', async () => {
		const { fake, ui } = await freshLoop();
		expect(await parentPrompt(fake, ui)).not.toContain('ralph_delegate');
		expect(fake.tools.has('ralph_delegate')).toBeFalse();
		expect(fake.pi.getActiveTools()).not.toContain('ralph_delegate');
		expect(fake.userMessages[0].text).not.toContain('ralph_delegate');
	});

	test('refuse delegation before reservation if the host exposes the worker to nested callers', async () => {
		const { call, ui, state } = await workerLoop();
		await call({ action: 'next' });
		Object.assign(ui.ctx, { tools: [{ name: 'read' }, { name: 'ralph_delegate' }] });
		await expect(call(params, 'ralph_delegate')).rejects.toThrow('model-only');
		expect(state()).not.toHaveProperty('workerLaunches');
	});

	test('request arguments cannot opt in to implementation', async () => {
		const { call, state } = await workerLoop();
		await call({ action: 'next' });
		await expect(call({ ...params, role: 'implement', writes: params.files, directEdits: true }, 'ralph_delegate')).rejects.toThrow('disabled');
		expect(state()).not.toHaveProperty('workerLaunches');
	});

	test('an unlimited session overrides a saved delegation cap; clearing it restores the cap and launch count', async () => {
		const { fake, ui, call, reply } = await workerLoop();
		await call({ action: 'next' });
		reply();
		const editCap = async (session: boolean, value: string) => {
			const view = await openLoopSettings(fake, ui);
			for (let i = 0; i < 3; i++) view.handleInput('\t');
			if (session) { view.handleInput('\r'); view.handleInput('\r'); }
			for (let i = 0; i < 5; i++) view.handleInput('\x1b[B');
			view.handleInput('\r');
			expect(stripVTControlCharacters(view.render(110).join('\n'))).toContain('0 for unlimited');
			view.handleInput('\x7f');
			if (value) view.handleInput(value);
			view.handleInput('\r');
			const rows = stripVTControlCharacters(view.render(110).join('\n'));
			view.handleInput('\x1b');
			return rows;
		};
		await editCap(false, '3');
		expect(await editCap(true, '0')).toMatch(/Delegations per task\s+Unlimited\s+·\s+In use: Unlimited \(Session\)/);
		for (let i = 0; i < 4; i++) expect(await call(params, 'ralph_delegate')).toContain('reported');
		expect(await editCap(true, '')).toMatch(/Delegations per task\s+Unset\s+·\s+In use: 3 \(Directory\)/);
		await expect(call(params, 'ralph_delegate')).rejects.toThrow('Delegations per task: 3');
	});

	test('malformed delegate calls do not charge the selected task or launch valid siblings', async () => {
		const { call, state, reply, signal } = await workerLoop();
		await call({ action: 'next' });
		const run = (input: Record<string, unknown>) => call(input, 'ralph_delegate');
		await expect(run({ ...params, files: undefined, task: '1' })).rejects.toThrow(/Provide files.*Omit task/);
		await expect(run({ ...params, task: '1' })).rejects.toThrow('Omit task');
		await expect(run({ ...params, additional: [{ ...params, files: undefined }] })).rejects.toThrow('additional[0]: Provide files');
		await expect(run({ ...params, additional: [{ ...params, writes: params.files }] })).rejects.toThrow('additional[0]: Omit writes');
		await expect(run({ ...params, skills: ['unknown'] })).rejects.toThrow('run: Use only exact parent-visible skill names');
		await expect(run({ ...params, additional: [{ ...params, skills: ['unknown'] }] })).rejects.toThrow('additional[0]: Use only exact parent-visible skill names');
		await expect(run({ role: 'implement', question: 'Fix' })).rejects.toThrow('Provide files, writes');
		await expect(run({ ...params, action: 'accept', handle: 'fake' })).rejects.toThrow('Unknown worker action');
		await expect(run({ ...params, action: 'decide', decisions: [] })).rejects.toThrow('Use only action decide and decisions');
		expect(signal()).toBeUndefined();
		expect(state()).not.toHaveProperty('workerLaunches');
		reply();
		expect(await run(params)).toContain('reported');
		expect(state()).toMatchObject({ workerLaunches: { 'task:1': 1 } });
	});

	test('selected task and unchanged assignment required; reported work never increments parent iteration', async () => {
		const { call, state, reply } = await workerLoop();
		await expect(call(params, 'ralph_delegate')).rejects.toThrow('Select');
		await call({ action: 'next' });
		const result = call(params, 'ralph_delegate');
		await call({ action: 'update', task: '1', body: 'New requirement' });
		reply();
		const answer = await result;
		expect(answer).toContain('stale');
		expect(answer).not.toContain('stale answer');
		expect(state()).toMatchObject({ iteration: 1, workerLaunches: { 'task:1': 1 } });
		await expect(call(params, 'ralph_delegate')).rejects.toThrow('limit');
	});

	for (const review of [false, true]) test(`taskless goal work is phase-gated, bounded and cannot claim the goal (review: ${review})`, async () => {
		const goal = '# ralph v2\n\nG "Build a menu" open\n' + (review ? '\nT 1 - "Render menu"\nD 1\n' : '');
		const loop = await workerLoop(false, goal);
		const { fake, ui, call, reply, state } = loop;
		const request = { ...params, role: review ? 'review' : 'investigate' };
		expect((await readResponse(loop))?.[0]?.arguments.role).toBe(request.role);
		const prompt = await parentPrompt(fake, ui);
		expect(prompt).toContain(`prefer ralph_delegate (role ${request.role})`);
		expect(prompt).toContain(review ? 'use review only' : 'use investigate only');
		expect(prompt.includes('select with ralph_todo next')).toBe(!review);
		await expect(call({ ...request, role: review ? 'investigate' : 'review' }, 'ralph_delegate')).rejects.toThrow('Select');
		const run = call(request, 'ralph_delegate');
		reply();
		expect(await run).toContain('reported');
		await expect(call(request, 'ralph_delegate')).rejects.toThrow('limit');
		expect(state()).toMatchObject({ iteration: 1, workerLaunches: { [review ? 're-evaluation' : 'planning']: 1 } });
		expect(readBacklog().goal()).toMatchObject({ status: 'open', checkpoint: null });
	});

	test('reopening and renumbering retain the launch charge; replacing the last task gets a new allowance', async () => {
		const { call, state, reply } = await workerLoop();
		await call({ action: 'next' });
		reply();
		expect(await call(params, 'ralph_delegate')).toContain('reported');
		await call({ action: 'complete', task: '1', note: 'Checked' });
		await call({ action: 'complete', task: '1', kind: 'reopen' });
		await call({ action: 'move', task: '1', direction: 'down' });
		await call({ action: 'delete', task: '1' });
		await call({ action: 'delete', task: '2' });
		await call({ action: 'next' });
		await expect(call(params, 'ralph_delegate')).rejects.toThrow('limit');
		await call({ action: 'delete', task: '1' });
		await call({ action: 'add-many', category: 'test', tasks: [{ title: 'Different task' }] });
		await call({ action: 'next' });
		expect(await call(params, 'ralph_delegate')).toContain('reported');
		await expect(call(params, 'ralph_delegate')).rejects.toThrow('limit');
		const task = readBacklog().findTaskByNumber('1')!;
		expect(task.id).not.toBe(1);
		expect(state()).toMatchObject({ workerLaunches: { 'task:1': 1, [`task:${task.id}`]: 1 } });
	});

	test('worker launches survive rollover, never reset stalls or create an iteration or a checkpoint', async () => {
		const { call, state, reply, fake, ui } = await workerLoop();
		await call({ action: 'next' });
		const before = state() as Record<string, unknown>;
		const result = call(params, 'ralph_delegate');
		reply();
		expect(await result).toContain('reported');
		expect(state()).toEqual({ ...before, workerLaunches: { 'task:1': 1 } });
		expect(readBacklog().listTasks()[0]?.checkpoint).toBeNull();
		await runRollover(fake, ui, '--now');
		const entry = ui.branchEntries.find(e => (e as { customType?: string }).customType === 'ralph-loop-state');
		expect(entry).toMatchObject({ data: { iteration: 2, workerLaunches: { 'task:1': 1 } } });
	});

	test('reload cancels in-flight work, restores its charge and cannot relaunch implicitly', async () => {
		const { fake, ui, call, signal } = await workerLoop();
		await call({ action: 'next' });
		const result = call(params, 'ralph_delegate');
		await flush();
		ui.branchEntries.push(...fake.entries);
		await fake.fire('session_start', ui.ctx, { reason: 'reload' });
		expect(signal()?.aborted).toBeTrue();
		expect(await result).toContain('cancelled');
		expect(fake.pi.getActiveTools()).not.toContain('ralph_delegate');
		await expect(call(params, 'ralph_delegate')).rejects.toThrow('disabled');
		if (lastState(fake)?.paused) await fake.commands.get('ralph')!.handler('resume', ui.ctx);
		await enable(fake, ui);
		await expect(call(params, 'ralph_delegate')).rejects.toThrow('limit');
	});

	test('a late nested read and the worker itself cannot defeat loop escape', async () => {
		const { fake, ui, call, settle, state } = await workerLoop();
		await call({ action: 'next' });
		await writeFile(join(dir, 'app.ts'), 'original');
		let release!: () => void;
		const pending = new Promise<void>(resolve => { release = resolve; });
		let started = false;
		Object.assign(ui.ctx.modelRegistry, { streamSimple: () => ({ async *[Symbol.asyncIterator]() {}, result: async () => ({
			role: 'assistant', stopReason: 'toolUse', content: [{ type: 'toolCall', id: 'read', name: 'read', arguments: { path: 'app.ts' } }]
		}) }) });
		Object.assign(ui.ctx, { executeTool: async () => {
			started = true;
			await pending;
			await fake.fire('tool_execution_end', ui.ctx, { parentToolCallId: 'delegation', toolName: 'read' });
			return { isError: true };
		} });
		const parent = new AbortController();
		const tool = fake.tools.get('ralph_delegate') as { execute(...args: unknown[]): Promise<unknown> };
		const run = tool.execute('delegation', params, parent.signal, undefined, ui.ctx);
		await flush();
		expect(started).toBeTrue();
		parent.abort();
		await run;
		await expect(call(params, 'ralph_delegate')).rejects.toThrow('cancelled worker tools');
		await expect(call({ action: 'complete', task: '1', note: 'too early' })).rejects.toThrow('outstanding');
		fake.fireEvent('loop-police:detection', { event: 'stagnation' });
		await fake.fire('tool_execution_end', ui.ctx, { toolName: 'ralph_delegate' });
		release();
		await flush();
		await settle();
		expect(state()).toMatchObject({ cycleReason: 'loop-escape', cycleQueued: true });
	});

	test('parent abort propagates through the tool signal and does not request another turn', async () => {
		const { fake, ui, call, signal } = await workerLoop();
		await call({ action: 'next' });
		const parent = new AbortController();
		const tool = fake.tools.get('ralph_delegate') as { execute(...args: unknown[]): Promise<{ content: {text:string}[] }> };
		const before = fake.userMessages.length;
		const result = tool.execute('delegation', params, parent.signal, undefined, ui.ctx);
		await flush();
		parent.abort();
		expect(signal()?.aborted).toBeTrue();
		expect((await result).content[0]?.text).toContain('cancelled');
		expect(fake.userMessages).toHaveLength(before);
	});

	for (const action of ['pause', 'stop', 'shutdown', 'decision', 'handoff', 'disable']) test(`${action} cancels the worker and discards late reports`, async () => {
		const { call, fake, ui, signal, reply } = await workerLoop();
		await call({ action: 'next' });
		const result = call(params, 'ralph_delegate');
		await flush();
		expect(signal()?.aborted).toBeFalse();
		if (action === 'shutdown') await fake.fire('session_shutdown', ui.ctx);
		else if (action === 'decision') await call({ question: 'Which option?' }, 'ralph_request_decision');
		else if (action === 'handoff') await call({ note: 'Need a fresh context.' }, 'ralph_cycle');
		else if (action === 'disable') {
			const view = await openLoopSettings(fake, ui);
			for (let i = 0; i < 3; i++) view.handleInput('\t');
			view.handleInput('\r'); view.handleInput('\r'); // Session
			view.handleInput('\x1b[B');
			view.handleInput('\r'); // enabled → unset (built-in off)
			expect(fake.pi.getActiveTools()).not.toContain('ralph_delegate');
		} else await fake.commands.get('ralph')!.handler(action, ui.ctx);
		const count = fake.userMessages.length;
		expect(signal()?.aborted).toBeTrue();
		reply();
		expect(await result).toContain('cancelled');
		expect(fake.userMessages.length).toBe(count);
	});
});

test('Models thinking choices follow the role model immediately and on reopening', async () => {
	const { fake, ui } = await freshLoop();
	const parent = { provider: 'local', id: 'parent', reasoning: true, thinkingLevelMap: { off: null, minimal: null, low: null, medium: null } };
	const qwen = { provider: 'local', id: 'qwen', reasoning: true, thinkingLevelMap: { minimal: null, low: null, high: null } };
	const fast = { provider: 'local', id: 'fast', reasoning: false };
	const catalog = { provider: qwen.provider, id: qwen.id, reasoning: false };
	Object.assign(ui.ctx, { model: parent, scopedModels: [], modelRegistry: { getAvailable: () => [catalog, fast] } });
	const open = async () => {
		const view = await openLoopSettings(fake, ui);
		for (let i = 0; i < 4; i++) view.handleInput('\t');
		view.handleInput('\x1b[B'); view.handleInput('\x1b[B');
		return view;
	};
	let view = await open();
	const rows = () => stripVTControlCharacters(view.render(130).join('\n'));
	const enter = () => view.handleInput('\r');
	const nextModel = () => {
		view.handleInput('\x1b[A');
		enter();
		view.handleInput('\x1b[B');
		enter();
		view.handleInput('\x1b[B');
	};
	enter();
	expect(rows()).toMatch(/Investigate thinking\s+high/);
	// The active session has enabled reasoning, but the registry still says off.
	Object.assign(ui.ctx, { model: qwen });
	nextModel();
	expect(rows()).toMatch(/Investigate model\s+local\/qwen/);
	expect(rows()).toMatch(/Investigate thinking\s+inherit/);
	enter();
	expect(rows()).toMatch(/Investigate thinking\s+off/);
	enter();
	expect(rows()).toMatch(/Investigate thinking\s+medium/);
	enter();
	expect(rows()).toMatch(/Investigate thinking\s+Unset\s+·\s+In use: inherit \(Default\)/);
	enter();
	nextModel();
	expect(rows()).toMatch(/Investigate thinking\s+off/);
	view.handleInput('\x1b');
	Object.assign(ui.ctx, { model: parent });
	view = await open();
	expect(rows()).toMatch(/Investigate model\s+local\/fast/);
	enter();
	expect(rows()).toMatch(/Investigate thinking\s+Unset\s+·\s+In use: inherit \(Default\)/);
	view.handleInput('\x1b[B'); view.handleInput('\x1b[B'); enter();
	expect(rows()).toMatch(/Review thinking\s+high/);
});

test('only the scoped store supplies model preferences, and no persisted source grants worker access', async () => {
	const { fake, ui } = await freshLoop();
	const grants = { enabled: true, parallel: true, directEdits: true, maxAgents: 32,
		maxDelegationsPerTask: 100, maxAgentRuntimeSeconds: 3600 };
	const legacy = { ...grants, models: { investigate: { thinking: 'high' }, review: { thinking: 'high' } } };
	ui.branchEntries.push(
		{ type: 'custom', customType: 'ralph-worker-models', data: { sessionId: 'test-session', ...legacy } },
		{ type: 'custom', customType: 'ralph-loop-config', data: { maxIterations: 10, workers: legacy, ...legacy } }
	);
	await writeFile(join(dir, '.pi', 'workers-test-session.json'), JSON.stringify(legacy));
	await writeFile(join(dir, '.pi', 'ralph-loop.json'), JSON.stringify({ maxIterations: 10, workers: legacy, ...legacy }));
	const storePath = join(agentDir, 'ralph', 'config.json');
	const inspect = async () => {
		await fake.fire('session_start', ui.ctx, { reason: 'resume' });
		expect(fake.pi.getActiveTools()).not.toContain('ralph_delegate');
		const view = await openLoopSettings(fake, ui);
		for (let i = 0; i < 3; i++) view.handleInput('\t');
		const workers = view.render(130);
		view.handleInput('\t');
		return stripVTControlCharacters([...workers, ...view.render(130)].join('\n'));
	};
	const beforeSave = await inspect();
	expect(beforeSave).toMatch(/Investigate thinking\s+Unset\s+·\s+In use: inherit \(Default\)/);
	expect(beforeSave).toMatch(/Review thinking\s+Unset\s+·\s+In use: inherit \(Default\)/);
	expect(existsSync(storePath)).toBeFalse();

	await writeFile(storePath, JSON.stringify({
		defaults: { maxIterations: 10, workers: legacy, ...legacy },
		workerModels: { ...grants, defaults: {
			...grants, investigate: { thinking: 'low', ...grants }, review: { thinking: 'inherit' }
		} }
	}));
	const rows = await inspect();
	expect(rows).toMatch(/Investigate thinking\s+Unset\s+·\s+In use: low \(Global\)/);
	expect(rows).toMatch(/Review thinking\s+Unset\s+·\s+In use: inherit \(Global\)/);
	expect(rows).toMatch(/Delegate work\s+Unset\s+·\s+In use: disabled \(Default\)/);
	expect(rows).toMatch(/Parallel workers\s+Unset\s+·\s+In use: disabled \(Default\)/);
	expect(rows).toMatch(/Enable implementation\s+Unset\s+·\s+In use: disabled \(Default\)/);
	expect(rows).toMatch(/Maximum workers\s+Unset\s+·\s+In use: 3 \(Default\)/);
	expect(rows).toMatch(/Delegations per task\s+Unset\s+·\s+In use: Unlimited \(Default\)/);
	expect(rows).toMatch(/Worker timeout \(seconds\)\s+Unset\s+·\s+In use: 300 \(Default\)/);
});

test('configuration keeps grants and role models separate at wide and narrow widths', async () => {
	const { fake, ui } = await freshLoop();
	Object.assign(ui.ctx, { modelRegistry: { getAvailable: () => [] } });
	const view = await openLoopSettings(fake, ui);
	expect(ui.customOptions.at(-1)).toMatchObject({ overlay: true, overlayOptions: { anchor: 'center', width: 90, maxHeight: 20 } });
	const geometry = () => [28, 42, 54, 112].map(width => {
		const lines = view.render(width).map(stripVTControlCharacters);
		const border = '─'.repeat(Math.min(90, width) - 2);
		expect(lines[0]).toBe(`╭${border}╮`);
		expect(lines.at(-1)).toBe(`╰${border}╯`);
		const divider = lines.findIndex(line => line === `├${border}┤`);
		expect(divider).toBeGreaterThan(0);
		expect(lines.slice(1, -1).filter((_, i) => i + 1 !== divider).every(line => line.startsWith('│') && line.endsWith('│'))).toBe(true);
		return { height: lines.length, divider, top: lines[0], bottom: lines.at(-1) };
	});
	const initialGeometry = geometry();
	const text = (width = 42) => {
		expect(geometry()).toEqual(initialGeometry);
		const lines = view.render(width);
		expect(lines.every(line => visibleWidth(line) <= width)).toBe(true);
		return stripVTControlCharacters(lines.join('\n'));
	};
	expect(text(112)).toContain('[Loop]');
	expect(text(112)).not.toContain('Delegate work');
	expect(text(28)).toContain('[Loop] 1/6');
	for (let i = 0; i < 3; i++) view.handleInput('\t');
	expect(text()).toContain('[Workers] 4/6');
	expect(text()).toMatch(/Enable implementation\s+Unset/);
	expect(text()).not.toContain('Investigate thinking');
	for (let i = 0; i < 4; i++) view.handleInput('\x1b[B');
	expect(text()).toMatch(/→ Maximum workers\s+Unset/);
	expect(text()).toContain('In use: 3 (Default)');
	view.handleInput('\r'); // worker limit editor
	view.handleInput('\t'); // editor owns this key until it closes
	expect(text()).toContain('Maximum workers (1–32)');
	expect(text()).toContain('Esc: back');
	view.handleInput('\x1b');
	view.handleInput('\t');
	expect(text()).toContain('[Models] 5/6');
	expect(text()).toContain('Save to: Directory (Git branch)');
	expect(text()).toMatch(/Save to\s+Directory/);
	expect(text()).toMatch(/Implement thinking\s+Unset/);
	expect(text()).not.toContain('Delegate work');
	view.handleInput('\x1b[B');
	view.handleInput('\r'); // model picker
	expect(text()).toContain('Esc: back');
	expect(text()).toContain('Save to: Directory');
	view.handleInput('\x1b');
	view.handleInput('\x1b[A');
	view.handleInput('\r'); // switch to Global without moving the panel
	expect(text()).toMatch(/Save to\s+Global/);
	view.handleInput('\x1b[B');
	view.handleInput('\r');
	expect(text()).toContain('Save to: Global');
	expect(text(112)).toContain('Esc: back');
	view.handleInput('\x1b');
	view.handleInput('\x1b[Z');
	expect(text()).toMatch(/→ Maximum workers\s+Unset/);
});

test('configuration keeps the focused setting visible after resizing to a short pane', () => {
	initTheme();
	let height = 32;
	const changes: string[] = [];
	const items = Array.from({ length: 6 }, (_, index) => ({
		id: `worker.test${index}`, label: `Setting ${index + 1}`, currentValue: 'off', values: ['off', 'on']
	}));
	const theme = { fg: (_color: string, value: string) => value, bold: (value: string) => value };
	const view = createRalphSettings(items, theme, (id, value) => changes.push(`${id}=${value}`), () => {}, () => {}, () => height);
	for (let i = 0; i < 3; i++) view.handleInput('\t');
	for (let i = 0; i < 5; i++) view.handleInput('\x1b[B');
	const text = () => stripVTControlCharacters(view.render(42).join('\n'));
	expect(text()).toMatch(/→ Setting 6\s+off/);
	height = 7;
	expect(view.render(42)).toHaveLength(7);
	expect(text()).toMatch(/→ Setting 6\s+off/);
	view.handleInput('\r');
	expect(view.render(42)).toHaveLength(7);
	expect(text()).toMatch(/→ Setting 6\s+on/);
	expect(changes).toEqual(['worker.test5=on']);
});

test('Workers settings use Session, Directory and Global with Unset and no cross-session updates', async () => {
	const { fake, ui } = await freshLoop();
	const existing = createFakePi();
	const existingUi = createFakeCtx(dir);
	extension(existing.pi as never);
	await existing.fire('session_start', existingUi.ctx, { reason: 'startup' });
	const open = async (target = fake, ctx = ui) => {
		const view = await openLoopSettings(target, ctx);
		for (let i = 0; i < 3; i++) view.handleInput('\t');
		return view;
	};
	let view = await open();
	const enter = () => view.handleInput('\r');
	const down = () => view.handleInput('\x1b[B');
	const up = () => view.handleInput('\x1b[A');
	const text = () => stripVTControlCharacters(view.render(130).join('\n'));
	const status = () => statusLine(ui.widgets);
	expect(status()).toContain('workers: off (0)');
	enter(); // Global
	for (let i = 0; i < 3; i++) { down(); enter(); }
	down(); enter(); view.handleInput('\x7f'); view.handleInput('5'); enter();
	expect(text()).toMatch(/Maximum workers\s+5\s+·\s+In use: 5 \(Global\)/);
	expect(status()).toContain('workers: parallel+direct (0/5)');
	expect(fake.pi.getActiveTools()).toContain('ralph_delegate');
	// Opening config in an existing session does not reread another session's save.
	expect(stripVTControlCharacters((await open(existing, existingUi)).render(130).join('\n'))).toMatch(/Delegate work\s+Unset\s+·\s+In use: disabled \(Default\)/);
	expect(existing.pi.getActiveTools()).not.toContain('ralph_delegate');

	await fake.fire('session_shutdown', ui.ctx);
	await fake.fire('session_start', ui.ctx, { reason: 'reload' });
	expect(fake.pi.getActiveTools()).toContain('ralph_delegate');
	expect(status()).toContain('workers: parallel+direct (0/5)');
	view = await open();
	down(); enter(); // Directory disables delegation even with Global enabled.
	expect(text()).toMatch(/Delegate work\s+disabled\s+·\s+In use: disabled \(Directory\)/);
	expect(fake.pi.getActiveTools()).not.toContain('ralph_delegate');
	up(); enter(); enter(); // Session
	down(); enter(); // Session enables delegation for now.
	expect(text()).toMatch(/Delegate work\s+enabled\s+·\s+In use: enabled \(Session\)/);
	expect(status()).toContain('workers: parallel+direct (0/5)');
	enter(); // Unset Session, back to Directory disabled.
	expect(text()).toMatch(/Delegate work\s+Unset\s+·\s+In use: disabled \(Directory\)/);
	expect(status()).toContain('workers: off (0)');
	up(); enter(); // Directory
	down(); enter(); enter(); // Directory enabled, then Unset → Global enabled.
	expect(text()).toMatch(/Delegate work\s+Unset\s+·\s+In use: enabled \(Global\)/);
	expect(fake.pi.getActiveTools()).toContain('ralph_delegate');

	// A temporary limit is applied, then clearing the input unsets it.
	up(); enter(); enter(); // Session
	for (let i = 0; i < 4; i++) down();
	enter(); view.handleInput('\x7f'); view.handleInput('2'); enter();
	expect(status()).toContain('workers: parallel+direct (0/2)');
	enter(); view.handleInput('\x7f'); enter();
	expect(status()).toContain('workers: parallel+direct (0/5)');
	// An override not cleared by the user still disappears on reload.
	enter(); view.handleInput('\x7f'); view.handleInput('2'); enter();
	await fake.fire('session_shutdown', ui.ctx);
	await fake.fire('session_start', ui.ctx, { reason: 'reload' });
	expect(status()).toContain('workers: parallel+direct (0/5)');
});

describe('commit policy', () => {
	test('new configs group tasks into milestones and flush verified work before stopping', async () => {
		const { fake, call, state } = await freshLoop();
		expect(state()).toMatchObject({ commitPolicy: 'milestone' });
		expect(fake.userMessages[0].text).toContain('Group related tasks');
		expect(await call({action:'complete', task:'1', note:'Verified.'})).toContain('if this closes a verified milestone');
		const count = readBacklog().counts().total;
		for (let i = 2; i <= count; i++) {
			const result = await call({action:'complete', task:String(i), note:'Verified.'});
			if (i === count) expect(result).toContain('Commit completed, verified work locally if needed, then stop working');
		}
	});

	test('legacy config keeps task commits; the Loop tab changes the active policy and saves it', async () => {
		await writeFile(autoFile(), RALPH_V1);
		const fake = createFakePi();
		extension(fake.pi as never);
		const ui = createFakeCtx(dir);
		await startLoop(fake, ui);
		expect(fake.userMessages[0].text).toContain('Commit the completed task locally');
		const view = await openLoopSettings(fake, ui);
		// In the Loop tab: scope, auto mode, DND, commit policy.
		for (let i = 0; i < 3; i++) view.handleInput('\x1b[B');
		view.handleInput('\r');
		expect(fake.entries.filter(e => e.customType === 'ralph-loop-state').at(-1)?.data).toMatchObject({commitPolicy:'manual'});
		await flush();
		const reload = createFakePi();
		extension(reload.pi as never);
		await startLoop(reload, createFakeCtx(dir));
		expect(reload.userMessages[0].text).toContain('Do not stage, commit or push');
	});

	for (const cycleOn of ['budget','task']) test(`manual never requests a commit during ${cycleOn} handoff`, async () => {
		await writeFile(join(dir,'.pi','ralph-loop.json'),JSON.stringify({
			contextThresholds:{}, commitPolicy:'manual', cycleOn, finishUpWorkToolLimit:1
		}));
		await writeFile(autoFile(), RALPH_V1);
		const fake = createFakePi();
		extension(fake.pi as never);
		const ui = createFakeCtx(dir);
		await startLoop(fake, ui);
		const tool = fake.tools.get('ralph_todo') as {execute: (...args:unknown[])=>Promise<{content:{text:string}[]}>};
		const done = await tool.execute('id',{action:'complete',task:'1',note:'Verified.'},undefined,undefined,ui.ctx);
		expect(done.content[0].text).toContain('Leave changes uncommitted');
		ui.usagePercent.value = 75;
		await fake.fire('agent_settled',ui.ctx);
		expect(fake.userMessages.at(-1)?.text).toContain('Do not stage, commit or push');
		await fake.fire('tool_execution_end',ui.ctx,{toolName:'read'});
		expect(fake.userMessages.at(-1)?.text).toContain('leave changes uncommitted');
	});
});

describe('budget cycling and handoff', () => {
	test('twelve small tasks fit one execution context and still require fresh goal review', async () => {
		const tasks = Array.from({length:12}, (_,i) => `T ${i+1} - "Task ${i+1}"`).join('\n\n');
		const {fake, call, settle, state} = await freshLoop(`# ralph v2\n\nG "Ship features" open\n\n${tasks}\n`, true);
		for (let i=1; i<=12; i++) {
			await call({action:'next'});
			const result = await call({action:'complete', task:String(i), note:'Passed focused tests.'});
			expect(result).toContain(i === 12 ? 'then stop' : 'Continue with the next');
		}
		expect(state()).toMatchObject({iteration:1, cycleOn:'budget'});
		await settle(); await settle();
		expect(state()).toMatchObject({iteration:2, baseline:{phase:'re-evaluation'}});
		expect(fake.userMessages.at(-1)?.text).toContain('Verify every acceptance criterion');
		expect(readBacklog().goal()?.status).toBe('open');
	});

	test('long-run preset is opt-in and does not change context threshold', async () => {
		const {fake, ui, state} = await freshLoop();
		Object.assign(ui.ctx, {hasUI:true});
		Object.assign(ui.ctx.ui, {confirm:async () => false});
		await fake.commands.get('ralph')!.handler('config long-run',ui.ctx);
		expect(state()).toMatchObject({maxIterations:10});
		Object.assign(ui.ctx.ui, {confirm:async () => true});
		await fake.commands.get('ralph')!.handler('config long-run',ui.ctx);
		await flush();
		expect(state()).toMatchObject({maxIterations:30, contextThreshold:0.5, maxStalledIterations:3});
	});

	test('a completion grants a single continuation, not a spin on the iteration baseline', async () => {
		const { fake, call, settle, state, ui } = await freshLoop();
		expect(state()).toMatchObject({cycleOn: 'budget'});
		await call({ action: 'complete', task: '1', note: 'Fixed and tested.' });
		await settle();
		await fake.fire('agent_start', ui.ctx);
		await settle();
		await settle();
		expect(fake.userMessages.filter(m => m.text.includes('Continue the loop'))).toHaveLength(1);
		expect(state()).toMatchObject({paused: true});
	});

	test('two cuts resume the same reordered task without carrying the whole backlog', async () => {
		const {fake, call, settle, ui, state} = await freshLoop(RALPH_V1.replace('T 2', 'B 1\n  Must preserve behavior.\n\nT 2'));
		await call({ action: 'next' });
		for (const note of ['Found the reproduction', 'Fixed the first case']) {
			await call({action:'checkpoint', task:'1', note});
			ui.usagePercent.value = 55;
			await settle();
			await settle();
			const prompt = fake.userMessages.at(-1)!.text;
			expect(prompt).toContain(note);
			expect(prompt).toContain('Must preserve behavior.');
			expect(prompt).not.toContain('Task two');
			expect(prompt).not.toContain('project skill');
		}
		expect(state()).toMatchObject({iteration: 3});
		const backlog = readBacklog();
		backlog.moveTask('1', 'down', 1);
		backlog.save(autoFile());
		expect(await call({action:'next'})).toContain('Next task: 2 Task one');
		await call({action:'delete', task:'2'});
		expect(await call({action:'next'})).toContain('Next task: 1 Task two');
	});

	test('a repeated finding stalls after three handoffs; explicit resume preserves the absolute count', async () => {
		const { fake, call, settle, ui, state } = await freshLoop();
		const finding = { experiment: 'bun test parser', result: 'failed on empty input' };
		for (let i = 1; i <= 4; i++) {
			await call({action:'checkpoint', task:'1', note:`Still working, attempt ${i}`, finding});
			ui.usagePercent.value = 55;
			await settle(); await settle();
			expect(state()).toMatchObject({progress:{streak:i-1, scored:i}});
		}
		expect(state()).toMatchObject({paused:true, stallPaused:true, iteration:4});
		await settle();
		expect(state()).toMatchObject({progress:{streak:3}});
		await fake.commands.get('ralph')!.handler('resume Try a different parser.',ui.ctx);
		await flush();
		expect(state()).toMatchObject({paused:false, iteration:5, progress:{streak:0}});
		expect(fake.userMessages.at(-1)?.text).toContain('Try a different parser.');
	});

	test('the absolute limit wins over the stall pause and saves the last checkpoint', async () => {
		await writeFile(join(dir,'.pi','ralph-loop.json'), JSON.stringify({contextThresholds:{},maxIterations:1,maxStalledIterations:1}));
		await writeFile(autoFile(),RALPH_V1);
		const fake = createFakePi();
		const ui = createFakeCtx(dir);
		extension(fake.pi as never);
		await startLoop(fake,ui);
		ui.usagePercent.value = 60;
		await fake.fire('agent_settled',ui.ctx);
		const todo = fake.tools.get('ralph_todo') as {execute: (...args:unknown[]) => Promise<unknown>};
		await todo.execute('id',{action:'checkpoint',task:'1',note:'Next: try fixtures.'},undefined,undefined,ui.ctx);
		await fake.fire('agent_settled',ui.ctx);
		await flush();
		expect(readBacklog().nextOpenTask()?.checkpoint).toBe('Next: try fixtures.');
		expect(ui.notifications.at(-1)?.message).toContain('maximum of 1');
		expect(ui.notifications.at(-1)?.message).toContain('/ralph start');
	});

	test('missing checkpoint gets one retry, then pauses without cutting', async () => {
		const {fake, call, settle, ui, state} = await freshLoop();
		await call({action:'next'});
		ui.usagePercent.value = 55;
		await settle(); await settle(); await settle();
		expect(state()).toMatchObject({paused:true, iteration:1});
		expect(fake.customMessages.some(m => m.message.customType === 'ralph-loop-context-boundary')).toBe(false);
	});
});

describe('ralph-loop extension', () => {
	beforeEach(async () => {
		await writeFile(autoFile(), RALPH_V1);
	});

	test('start reports iteration and per-task counters in the status bar', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);

		await startLoop(fake, fakeCtx);

		expect(fake.userMessages.length).toBe(1);
		expect(fake.userMessages[0].text).toContain('Run the Ralph loop');
		const status = statusLine(fakeCtx.widgets);
		expect(status).toContain('Ralph: on (compaction)');
		expect(status).toContain('iteration 1/10');
		expect(status).toContain('task: 1/3 (iteration 1)');
		// Compaction mode defaults to on: the modifier is in the status bar.
		expect(status).toContain('compaction');
	});

	test('numbered next selects an open task without replacing the plan and keeps the status count separate', async () => {
		const { fake, ui, call, state } = await freshLoop();

		const selected = await call({ action: 'next', task: '2' });
		expect(selected).toContain('Next task: 2 Task two');
		expect(state()).toMatchObject({ activeTaskId: 2, activeTaskTitle: 'Task two' });
		expect(readBacklog().listTasks().filter(task => !task.done)).toHaveLength(3);

		const status = statusLine(ui.widgets);
		expect(status).toContain('task: 1/3 (iteration 1)');
		expect(status).toContain('active: #2 Task two');

		// Default next resumes the explicitly selected task rather than restarting
		// at the first open task or discarding the other tasks.
		expect(await call({ action: 'next' })).toContain('Next task: 2 Task two');
		expect(readBacklog().listTasks().filter(task => !task.done)).toHaveLength(3);
	});

	test('numbered next cannot switch tasks while a handoff is pending', async () => {
		const { fake, ui, call, state } = await freshLoop();
		await call({ action: 'next', task: '2' });
		const cycle = fake.tools.get('ralph_cycle') as {
			execute: (...args: unknown[]) => Promise<unknown>;
		};
		await cycle.execute('id', { note: 'Save the current work' }, undefined, undefined, ui.ctx);
		expect(state()).toMatchObject({ cycleQueued: true, activeTaskId: 2 });

		expect(await call({ action: 'next', task: '3' })).toContain('Handoff pending');
		expect(state()).toMatchObject({ activeTaskId: 2, activeTaskTitle: 'Task two' });
		expect(readBacklog().listTasks().filter(task => !task.done)).toHaveLength(3);
		// Resuming the already-selected task remains safe during the handoff.
		expect(await call({ action: 'next' })).toContain('Next task: 2 Task two');
	});

	test('the status bar shows the cycle policy', async () => {
		// Active task loop: the resolved policy (built-in task).
		{
			const fake = createFakePi();
			extension(fake.pi as never);
			const fakeCtx = createFakeCtx(dir);
			await writeFile(autoFile(), RALPH_V1);
			await startLoop(fake, fakeCtx);
			expect(statusLine(fakeCtx.widgets)).toContain('cycle: task');
		}
		// A configured budget policy shows for the active loop.
		{
			await writeFile(
				join(dir, '.pi', 'ralph-loop.json'),
				`${JSON.stringify({ contextThresholds: {}, dndMode: false, maxIterations: 10, cycleOn: { tasks: 'budget', goal: 'task', auto: 'budget' } }, null, '\t')}\n`
			);
			const fake = createFakePi();
			extension(fake.pi as never);
			const fakeCtx = createFakeCtx(dir);
			await writeFile(autoFile(), RALPH_V1);
			await startLoop(fake, fakeCtx);
			expect(statusLine(fakeCtx.widgets)).toContain('cycle: budget');
		}
		// Idle with auto mode on: the armed auto loop's policy.
		{
			await writeFile(
				join(dir, '.pi', 'ralph-loop.json'),
				`${JSON.stringify({ contextThresholds: {}, dndMode: false, maxIterations: 10, autoMode: 'on', cycleOn: { tasks: 'task', goal: 'task', auto: 'task' } }, null, '\t')}\n`
			);
			const fake = createFakePi();
			extension(fake.pi as never);
			const fakeCtx = createFakeCtx(dir);
			await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });
			const status = statusLine(fakeCtx.widgets);
			expect(status).toContain('Ralph: auto');
			expect(status).toContain('cycle: task');
		}
		// Idle with auto mode off: no loop, no cycle segment.
		{
			await writeFile(
				join(dir, '.pi', 'ralph-loop.json'),
				`${JSON.stringify({ contextThresholds: {}, dndMode: false, maxIterations: 10 }, null, '\t')}\n`
			);
			const fake = createFakePi();
			extension(fake.pi as never);
			const fakeCtx = createFakeCtx(dir);
			await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });
			expect(statusLine(fakeCtx.widgets)).not.toContain('cycle:');
		}
	});

	test('start is refused while a loop is already active', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);

		await startLoop(fake, fakeCtx);
		expect(fake.userMessages.length).toBe(1);

		await fake.commands.get('ralph')!.handler('start', fakeCtx.ctx);
		expect(fake.userMessages.length).toBe(1);
		expect(fakeCtx.notifications.at(-1)?.message).toBe('Ralph loop is already active — /ralph stop to end it first');
	});

	test('appends the no-re-trigger guardrail to the system prompt only while the loop is active', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);

		// Loop not active: the handler must not touch the system prompt.
		const idle = await fake.fire('before_agent_start', fakeCtx.ctx, {
			prompt: 'hello',
			systemPrompt: 'BASE'
		});
		expect(idle).toBeUndefined();

		await startLoop(fake, fakeCtx);

		const result = (await fake.fire('before_agent_start', fakeCtx.ctx, {
			prompt: 'hello',
			systemPrompt: 'BASE'
		})) as { systemPrompt?: string } | undefined;
		expect(result).toBeDefined();
		expect(result!.systemPrompt.startsWith('BASE\n\n')).toBe(true);
		expect(result!.systemPrompt).toContain('no periodic re-trigger');
		expect(result!.systemPrompt).toContain('misperception');
		expect(result!.systemPrompt).toContain('answer it, apply any new direction');
		expect(result!.systemPrompt).toContain('resume the ongoing work in the same context');
	});

	test('loop-police reasoning-loop detection instructs the model to cycle; other detections are ignored', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);

		// No active loop and auto mode off (default): ralph_cycle would fail and
		// there is no auto loop to arm, so the detection is ignored.
		fake.fireEvent('loop-police:detection', { event: 'stagnation' });
		expect(fake.userMessages.length).toBe(0);

		await startLoop(fake, fakeCtx);
		expect(fake.userMessages.length).toBe(1);

		// A reasoning-loop detection instructs a cycle, naming the event.
		fake.fireEvent('loop-police:detection', { event: 'stagnation', consecutiveLoops: 1 });
		expect(fake.userMessages.length).toBe(2);
		const instruction = fake.userMessages[1].text;
		expect(instruction).toContain('Automated Ralph loop instruction');
		expect(instruction).toContain('ralph_cycle');
		expect(instruction).toContain('stagnation');

		// Tool-call and output-stream detections are ignored.
		for (const event of ['tool_loop', 'file_scan_loop', 'redundant_reread', 'search_spiral', 'output_loop', 'output_semantic_loop']) {
			fake.fireEvent('loop-police:detection', { event });
		}
		expect(fake.userMessages.length).toBe(2);

		// A pending cycle suppresses further instructions (the recording prompt
		// from ralph_cycle is the only new message).
		const cycle = fake.tools.get('ralph_cycle') as {
			execute: (id: string, params: Record<string, unknown>, signal: unknown, onUpdate: unknown, ctx: unknown) => Promise<unknown>;
		};
		await cycle.execute('t', { note: 'stuck' }, undefined, undefined, fakeCtx.ctx);
		expect(fake.userMessages.length).toBe(3);
		fake.fireEvent('loop-police:detection', { event: 'stagnation' });
		expect(fake.userMessages.length).toBe(3);
	});

	test('loop-police reasoning-loop detection arms the auto loop and queues the escape cycle when no loop is active', async () => {
		await writeFile(
			join(dir, '.pi', 'ralph-loop.json'),
			`${JSON.stringify({ contextThresholds: {}, dndMode: false, maxIterations: 10, autoMode: 'on' }, null, '\t')}\n`
		);
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);

		await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });
		// The detection event carries no ctx: the handler arms with the last
		// agent_start's context.
		await fake.fire('agent_start', fakeCtx.ctx);

		fake.fireEvent('loop-police:detection', { event: 'stagnation' });
		await flush();

		// The auto loop is armed (iteration 1) and the escape cycle is queued:
		// the recording prompt is steered into loop-police's recovery turn.
		const status = statusLine(fakeCtx.widgets);
		expect(status).toContain('Ralph (auto)');
		expect(status).toContain('finishing');
		expect(status).toContain('iteration 1/10');
		expect(fake.userMessages.length).toBe(1);
		expect(fake.userMessages[0].text).toContain('A reasoning loop was detected');
		expect(fake.userMessages[0].text).toContain('Finish up now');
		expect(fake.userMessages[0].options).toEqual({ triggerTurn: true, deliverAs: 'steer' });
		// The persisted state carries the loop-escape cycle reason.
		const stateEntry = [...fake.entries].reverse().find((entry) => entry.customType === 'ralph-loop-state');
		expect((stateEntry?.data as { cycleReason?: string })?.cycleReason).toBe('loop-escape');
	});

	test('loop-police detection does not re-arm the auto loop after an explicit stop', async () => {
		await writeFile(
			join(dir, '.pi', 'ralph-loop.json'),
			`${JSON.stringify({ contextThresholds: {}, dndMode: false, maxIterations: 10, autoMode: 'on' }, null, '\t')}\n`
		);
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);

		await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });
		await fake.commands.get('ralph')!.handler('start', fakeCtx.ctx);
		expect(statusLine(fakeCtx.widgets)).toContain('Ralph (auto)');
		await fake.commands.get('ralph')!.handler('stop', fakeCtx.ctx);
		expect(statusLine(fakeCtx.widgets)).not.toContain('Ralph (auto)');

		await fake.fire('agent_start', fakeCtx.ctx);
		fake.fireEvent('loop-police:detection', { event: 'stagnation' });
		await flush();

		// The explicit stop wins over the loop-escape arming: no re-arm, no
		// new message (only the start's iteration prompt was sent).
		expect(statusLine(fakeCtx.widgets)).not.toContain('Ralph (auto)');
		expect(fake.userMessages.length).toBe(1);
	});

	test('an ignored cycle instruction is enforced at settle when the model never calls ralph_cycle', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);

		await startLoop(fake, fakeCtx);
		fake.fireEvent('loop-police:detection', { event: 'stagnation' });
		expect(fake.userMessages.length).toBe(2); // iteration prompt + intercept

		// The model ignores the instruction; the turn settles without a cycle.
		fakeCtx.usagePercent.value = 10;
		await fake.fire('agent_settled', fakeCtx.ctx);

		// The extension queues the escape cycle itself: the context cut does
		// not depend on the stuck model's cooperation.
		expect(statusLine(fakeCtx.widgets)).toContain('finishing');
		expect(fake.userMessages.length).toBe(3);
		expect(fake.userMessages[2].text).toContain('A reasoning loop was detected');
		expect(fake.userMessages[2].text).toContain('Finish up now');
		const stateEntry = [...fake.entries].reverse().find((entry) => entry.customType === 'ralph-loop-state');
		expect((stateEntry?.data as { cycleReason?: string })?.cycleReason).toBe('loop-escape');
	});

	test('a disputed detection backed by progress is accepted: no forced cycle, a renewed detection re-arms', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);

		await startLoop(fake, fakeCtx);
		fake.fireEvent('loop-police:detection', { event: 'stagnation' });
		expect(fake.userMessages.length).toBe(2); // iteration prompt + intercept

		// The model disputes the detection and keeps doing actual work after
		// it: the settle accepts the dispute instead of forcing the cut.
		await fake.fire('tool_execution_end', fakeCtx.ctx, { toolName: 'bash' });
		fakeCtx.usagePercent.value = 10;
		await fake.fire('agent_settled', fakeCtx.ctx);

		// No escape cycle: the loop keeps running the current iteration.
		expect(statusLine(fakeCtx.widgets)).not.toContain('finishing');
		expect(fake.userMessages.length).toBe(2);
		const stateEntry = [...fake.entries].reverse().find((entry) => entry.customType === 'ralph-loop-state');
		expect((stateEntry?.data as { cycleQueued?: boolean })?.cycleQueued).toBe(false);

		// A renewed detection re-arms the intercept: the safety net for a
		// model that disputes while still not progressing.
		fake.fireEvent('loop-police:detection', { event: 'stagnation' });
		expect(fake.userMessages.length).toBe(3);
	});

	test('a renewed detection enforces the escape: the stuck run is aborted and the cycle queued', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);

		await startLoop(fake, fakeCtx);
		await fake.fire('agent_start', fakeCtx.ctx);
		// A run is active (the model is looping).
		fakeCtx.idle.value = false;

		// First detection: the model is asked to call ralph_cycle.
		fake.fireEvent('loop-police:detection', { event: 'stagnation' });
		expect(fake.userMessages.length).toBe(2);
		expect(fakeCtx.abortCalls.value).toBe(0);

		// The model ignores it and loops on: the renewed detection enforces —
		// the stuck run is aborted and the escape cycle is queued. The
		// recording prompt is NOT sent yet: the abort suppresses pi's queued
		// continuations, so a followUp sent now would never be delivered
		// (session 01a0c400) — the settle delivers it instead.
		fake.fireEvent('loop-police:detection', { event: 'stagnation' });
		expect(fakeCtx.abortCalls.value).toBe(1);
		expect(statusLine(fakeCtx.widgets)).toContain('finishing');
		expect(fake.userMessages.length).toBe(2);
		const stateEntry = [...fake.entries].reverse().find((entry) => entry.customType === 'ralph-loop-state');
		expect((stateEntry?.data as { cycleReason?: string })?.cycleReason).toBe('loop-escape');

		// The aborted run settles: the self-abort must not pause the loop, and
		// the settle delivers the deferred recording prompt (the session is
		// idle, so it starts the recording turn).
		await fake.fire('message_end', fakeCtx.ctx, { message: { role: 'assistant', stopReason: 'aborted' } });
		await fake.fire('agent_settled', fakeCtx.ctx);
		expect(statusLine(fakeCtx.widgets)).not.toContain('paused');
		expect(statusLine(fakeCtx.widgets)).toContain('finishing');
		expect(fake.userMessages.length).toBe(3);
		expect(fake.userMessages[2].text).toContain('A reasoning loop was detected');
		expect(fake.userMessages[2].text).toContain('Finish up now');
		expect(fake.userMessages[2].options).toEqual({ triggerTurn: true, deliverAs: 'followUp' });

		// The recording turn runs with a fresh run signal (like pi: each run
		// has its own abort signal) and settles: the fresh iteration starts
		// from the cut.
		fakeCtx.newRun();
		await fake.fire('agent_start', fakeCtx.ctx);
		await fake.fire('message_end', fakeCtx.ctx, { message: { role: 'assistant', stopReason: 'stop' } });
		await fake.fire('agent_settled', fakeCtx.ctx);
		await flush();
		expect(statusLine(fakeCtx.widgets)).toContain('iteration 2/10');
		expect(fake.customMessages.some((m) => m.message.customType === 'ralph-loop-context-boundary')).toBe(true);
	});

	test('enforcement with no active run delivers the recording prompt immediately (no settle to wait for)', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);

		await startLoop(fake, fakeCtx);
		await fake.fire('agent_start', fakeCtx.ctx);
		// The session is idle: the detection lands in a gap where no run is
		// active, so no settle will come to deliver the deferred prompt.
		fakeCtx.idle.value = true;

		fake.fireEvent('loop-police:detection', { event: 'stagnation' });
		expect(fake.userMessages.length).toBe(2); // iteration prompt + nudge
		fake.fireEvent('loop-police:detection', { event: 'stagnation' });
		expect(fakeCtx.abortCalls.value).toBe(1);
		expect(statusLine(fakeCtx.widgets)).toContain('finishing');
		// No settle will fire, so the recording prompt is sent right away.
		expect(fake.userMessages.length).toBe(3);
		expect(fake.userMessages[2].text).toContain('Finish up now');
		expect(fake.userMessages[2].options).toEqual({ triggerTurn: true, deliverAs: 'followUp' });

		// The recording turn runs with a fresh run signal (like pi: each run
		// has its own abort signal) and settles: the fresh iteration starts.
		fakeCtx.newRun();
		await fake.fire('agent_start', fakeCtx.ctx);
		await fake.fire('message_end', fakeCtx.ctx, { message: { role: 'assistant', stopReason: 'stop' } });
		await fake.fire('agent_settled', fakeCtx.ctx);
		await flush();
		expect(statusLine(fakeCtx.widgets)).toContain('iteration 2/10');
	});

	test('a session resumed mid-cycle (recording turn pending) re-runs the recording turn', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);

		await startLoop(fake, fakeCtx);
		await fake.fire('agent_start', fakeCtx.ctx);
		fakeCtx.idle.value = false;

		// Enforcement queues the cycle and defers the recording prompt to the
		// settle — but the session quits before the aborted run settles.
		fake.fireEvent('loop-police:detection', { event: 'stagnation' });
		fake.fireEvent('loop-police:detection', { event: 'stagnation' });
		expect(statusLine(fakeCtx.widgets)).toContain('finishing');
		expect(fake.userMessages.length).toBe(2);
		const entry = [...fake.entries].reverse().find((e) => e.customType === 'ralph-loop-state')!;
		expect(entry.data.cycleQueued).toBe(true);
		expect(entry.data.cycleCheckpointing).toBe(true);

		// A fresh instance starts on the same session: the persisted state
		// carries the queued cycle with a pending checkpoint, so the recording
		// turn re-runs instead of the loop sitting dead.
		const reloaded = createFakePi();
		extension(reloaded.pi as never);
		const reloadedCtx = createFakeCtx(dir);
		reloadedCtx.ctx.sessionManager.getBranch = () => [entry];
		await reloaded.fire('session_start', reloadedCtx.ctx, { reason: 'startup' });
		expect(reloaded.userMessages.length).toBe(1);
		expect(reloaded.userMessages[0].text).toContain('Finish up now');
		expect(reloaded.userMessages[0].options).toEqual({ triggerTurn: true, deliverAs: 'followUp' });
	});

	test('loop-police stream abort nudges instead of pausing: the recovery turn runs, and the fallback queues the cycle if the model does not comply', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);

		await startLoop(fake, fakeCtx);
		await fake.fire('agent_start', fakeCtx.ctx);

		// A thinking-loop detection truncates the stream: loop-police aborts
		// the run itself. No nudge steer yet — a steer now would join the
		// dying run and be dropped (pi ends the run on an aborted stop without
		// draining the steering queue); the settle delivers it with the
		// recovery turn it starts.
		fake.fireEvent('loop-police:detection', { event: 'thinking_loop' });
		expect(fake.userMessages.length).toBe(1);
		expect(fakeCtx.abortCalls.value).toBe(0);

		// The aborted run settles: loop-police's own abort must not pause the
		// loop as a user Escape, and the escape must not be queued yet — the
		// settle starts the recovery turn with the nudge delivered.
		await fake.fire('message_end', fakeCtx.ctx, { message: { role: 'assistant', stopReason: 'aborted' } });
		await fake.fire('agent_settled', fakeCtx.ctx);
		expect(statusLine(fakeCtx.widgets)).not.toContain('paused');
		expect(statusLine(fakeCtx.widgets)).not.toContain('finishing');
		expect(fake.userMessages.length).toBe(2);
		expect(fake.userMessages[1].text).toContain('A reasoning loop was detected');
		expect(fake.userMessages[1].options).toEqual({ triggerTurn: true, deliverAs: 'followUp' });

		// The recovery turn runs with a fresh run signal and the model ignores
		// the nudge: the settle fallback queues the escape cycle.
		fakeCtx.newRun();
		await fake.fire('agent_start', fakeCtx.ctx);
		fakeCtx.usagePercent.value = 10;
		await fake.fire('message_end', fakeCtx.ctx, { message: { role: 'assistant', stopReason: 'stop' } });
		await fake.fire('agent_settled', fakeCtx.ctx);
		expect(statusLine(fakeCtx.widgets)).toContain('finishing');
		const stateEntry = [...fake.entries].reverse().find((entry) => entry.customType === 'ralph-loop-state');
		expect((stateEntry?.data as { cycleReason?: string })?.cycleReason).toBe('loop-escape');
	});

	test('loop-police output-loop abort does not pause the loop either (no nudge, recovery turn continues the work)', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);

		await startLoop(fake, fakeCtx);
		await fake.fire('agent_start', fakeCtx.ctx);

		// Output loops are not reasoning events: ralph sends no nudge, but the
		// run abort still must not pause the loop.
		fake.fireEvent('loop-police:detection', { event: 'output_loop' });
		expect(fake.userMessages.length).toBe(1);

		await fake.fire('message_end', fakeCtx.ctx, { message: { role: 'assistant', stopReason: 'aborted' } });
		await fake.fire('agent_settled', fakeCtx.ctx);
		expect(statusLine(fakeCtx.widgets)).not.toContain('paused');
		// The settle starts the recovery turn (loop-police's own triggerTurn
		// message was lost with the abort): a plain continue prompt, no nudge.
		expect(fake.userMessages.length).toBe(2);
		expect(fake.userMessages[1].text).toContain('cut by loop-police');
		expect(fake.userMessages[1].options).toEqual({ triggerTurn: true, deliverAs: 'followUp' });

		// The recovery turn settles cleanly: the loop just continues.
		fakeCtx.newRun();
		await fake.fire('agent_start', fakeCtx.ctx);
		fakeCtx.usagePercent.value = 10;
		await fake.fire('message_end', fakeCtx.ctx, { message: { role: 'assistant', stopReason: 'stop' } });
		await fake.fire('agent_settled', fakeCtx.ctx);
		expect(statusLine(fakeCtx.widgets)).not.toContain('paused');
		expect(statusLine(fakeCtx.widgets)).not.toContain('finishing');
	});

	test('a complied ralph_cycle clears the pending escape: no enforcement, and a later detection asks again', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);

		await startLoop(fake, fakeCtx);
		await fake.fire('agent_start', fakeCtx.ctx);

		fake.fireEvent('loop-police:detection', { event: 'stagnation' });
		const cycle = fake.tools.get('ralph_cycle') as {
			execute: (id: string, params: Record<string, unknown>, signal: unknown, onUpdate: unknown, ctx: unknown) => Promise<unknown>;
		};
		await cycle.execute('t', { note: 'stuck' }, undefined, undefined, fakeCtx.ctx);
		expect(fake.userMessages.length).toBe(3); // iteration prompt + intercept + recording prompt

		// A renewed detection while the cycle is pending is suppressed: no
		// abort, no second cycle.
		fake.fireEvent('loop-police:detection', { event: 'stagnation' });
		expect(fakeCtx.abortCalls.value).toBe(0);
		expect(fake.userMessages.length).toBe(3);

		// The recording turn settles: the fresh iteration starts.
		await fake.fire('agent_start', fakeCtx.ctx);
		await fake.fire('message_end', fakeCtx.ctx, { message: { role: 'assistant', stopReason: 'stop' } });
		await fake.fire('agent_settled', fakeCtx.ctx);
		await flush();
		expect(statusLine(fakeCtx.widgets)).toContain('iteration 2/10');

		// A detection in the fresh iteration starts a new ask — not an
		// enforcement (the pending flag was cleared by the complied cycle).
		fake.fireEvent('loop-police:detection', { event: 'stagnation' });
		expect(fakeCtx.abortCalls.value).toBe(0);
		expect(fake.userMessages.at(-1)?.text).toContain('ralph_cycle');
	});

	test('context-limit cycle finishes up, then starts a fresh iteration with incremented counters', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);

		await startLoop(fake, fakeCtx);
		expect(statusLine(fakeCtx.widgets)).toContain('iteration 1/10');

		// The iteration settles with context usage at/above the 50% threshold.
		fakeCtx.usagePercent.value = 55;
		await fake.fire('agent_settled', fakeCtx.ctx);

		// The loop must queue the finish-up turn and say so in the status bar.
		expect(statusLine(fakeCtx.widgets)).toContain('finishing');
		expect(fake.userMessages.at(-1)?.text).toContain('Finish up now');
		// The finish-up status line must carry the actual iteration number, not a placeholder.
		expect(statusLine(fakeCtx.widgets)).toContain('iteration 1/10');
		expect(fake.userMessages.at(-1)?.text).toContain('action "add"');
		// Stale todos are fixed in place: no duplicates accumulate.
		expect(fake.userMessages.at(-1)?.text).toContain('action "add-many"');
		expect(fake.userMessages.at(-1)?.text).toContain('Never delete or replace existing open tasks');

		// The checkpoint turn settles; the fresh iteration starts from the TODO.
		await fake.fire('agent_settled', fakeCtx.ctx);
		await flush();

		// The bar stays in the visible "starting" phase until the new turn streams.
		let status = statusLine(fakeCtx.widgets);
		expect(status).toContain('Ralph: starting');
		expect(status).toContain('iteration 2/10');
		expect(status).toContain('task: 1/3 (iteration 2)');

		// The first streaming update of the fresh iteration ends the phase. The
		// fresh (filtered) context reports low usage again.
		fakeCtx.usagePercent.value = 10;
		await fake.fire('message_update', fakeCtx.ctx);
		status = statusLine(fakeCtx.widgets);
		expect(status).toContain('Ralph: on');
		expect(status).toContain('iteration 2/10');
		// A context boundary was recorded and a fresh iteration prompt sent.
		expect(fake.customMessages.some((m) => m.message.customType === 'ralph-loop-context-boundary')).toBe(true);
		// Initial work, finish-up, and fresh work each get one instruction.
		expect(fake.userMessages).toHaveLength(3);
	});

	test('completed-task cycle increments the iteration and resets the per-task counter', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);

		await startLoop(fake, fakeCtx);

		// The model completes task one and settles with low context usage.
		await writeFile(autoFile(), RALPH_V2_TASK_ONE_DONE);
		fakeCtx.usagePercent.value = 10;
		await fake.fire('agent_settled', fakeCtx.ctx);

		// A dedicated progress-recording turn runs before the fresh iteration.
		let status = statusLine(fakeCtx.widgets);
		expect(status).toContain('Ralph: recording');
		expect(fake.userMessages.at(-1)?.text).toContain('completion log');
		// The ralph backlog is diffed by task id, so the prompt names the task, and it
		// is idempotent: the model only logs an entry if it is missing.
		expect(fake.userMessages.at(-1)?.text).toContain('was just completed: task 1');
		expect(fake.userMessages.at(-1)?.text).toContain('action "log" for task 1');
		expect(fake.userMessages.at(-1)?.text).toContain('no completion log entry yet');

		// The recording turn settles: only now does the fresh iteration start.
		await fake.fire('agent_settled', fakeCtx.ctx);
		await flush();

		// The "starting" phase stays visible until the fresh iteration streams.
		status = statusLine(fakeCtx.widgets);
		expect(status).toContain('Ralph: starting');
		expect(status).toContain('iteration 2/10');
		expect(status).toContain('task: 2/3 (iteration 1)');

		fakeCtx.usagePercent.value = 10;
		await fake.fire('message_update', fakeCtx.ctx);
		status = statusLine(fakeCtx.widgets);
		expect(status).toContain('Ralph: on');
		expect(fake.userMessages.at(-1)?.text).toContain('previous TODO item was completed');
		expect(fake.userMessages.at(-1)?.text).toContain('The backlog is accessible with the ralph_todo tool.');
	});

	test('completed-task cycle names the completed task in the recording prompt (ralph format)', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });
		await importTodo(fake, fakeCtx, 'import TODO.md');

		const ralph = fake.commands.get('ralph')!;
		await ralph.handler('start', fakeCtx.ctx);

		// The model completes task one through the tool and settles with low context usage.
		const tool = fake.tools.get('ralph_todo') as {
			execute: (
				id: string,
				params: Record<string, unknown>,
				signal: unknown,
				onUpdate: unknown,
				ctx: unknown
			) => Promise<unknown>;
		};
		await tool.execute('t', { action: 'complete', task: '1', note: 'Verified with bun test.' }, undefined, undefined, fakeCtx.ctx);
		fakeCtx.usagePercent.value = 10;
		await fake.fire('agent_settled', fakeCtx.ctx);

		// The recording prompt names the completed task directly and is idempotent:
		// the model only logs an entry if it is missing.
		const prompt = fake.userMessages.at(-1)?.text ?? '';
		expect(prompt).toContain('was just completed: task 1');
		expect(prompt).toContain('action "log" for task 1');
		expect(prompt).toContain('no completion log entry yet');
	});

	test('completed-task cycle identifies completions by timestamp when the model renumbers the backlog', async () => {
		// Task one is already done at baseline. The model completes task two,
		// then rewrites the file by hand with renumbered ids, so task two's new
		// id points at a slot that was done at baseline — the id diff alone can
		// no longer name it; its completion timestamp can.
		await writeFile(
			autoFile(),
			`# ralph v2

T 1 - "Task one"
D 1 2026-01-01T00:00:00Z

T 2 - "Task two"

T 3 - "Task three"
`
		);
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await startLoop(fake, fakeCtx);

		// Completion timestamps are second-granular: cross a second boundary so
		// the completion lands in a strictly later second than the baseline.
		const baselineSecond = Math.floor(Date.now() / 1000);
		while (Math.floor(Date.now() / 1000) === baselineSecond) await new Promise((resolve) => setTimeout(resolve, 50));

		const tool = fake.tools.get('ralph_todo') as {
			execute: (
				id: string,
				params: Record<string, unknown>,
				signal: unknown,
				onUpdate: unknown,
				ctx: unknown
			) => Promise<unknown>;
		};
		await tool.execute('t', { action: 'complete', task: '2', note: 'Verified with bun test.' }, undefined, undefined, fakeCtx.ctx);
		const completedAt = readBacklog().listTasks().find((task) => task.title === 'Task two')!.completedAt!;

		// The model rewrites the file by hand with renumbered ids: task two now
		// occupies the id slot that was done at baseline.
		await writeFile(
			autoFile(),
			`# ralph v2

T 1 - "Task two"
D 1 ${completedAt}

T 2 - "Task three"

T 3 - "Task one"
D 3 2026-01-01T00:00:00Z
`
		);

		fakeCtx.usagePercent.value = 10;
		await fake.fire('agent_settled', fakeCtx.ctx);

		// The recording prompt names the completed task by its new position, and
		// does not name the pre-existing completion.
		const prompt = fake.userMessages.at(-1)?.text ?? '';
		expect(prompt).toContain('was just completed: task 1');
	});

	test('mid-turn: crossing the threshold during streaming steers the checkpoint into the running turn', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);

		await startLoop(fake, fakeCtx);

		// A long turn crosses the 50% threshold while still streaming.
		fakeCtx.usagePercent.value = 55;
		await fake.fire('message_update', fakeCtx.ctx);

		// The finish-up prompt is steered into the running turn and the bar
		// shows "finishing" immediately, without waiting for the settle.
		const last = fake.userMessages.at(-1)!;
		expect(last.text).toContain('Finish up now');
		expect(last.options).toEqual({ triggerTurn: true, deliverAs: 'steer' });
		expect(statusLine(fakeCtx.widgets)).toContain('finishing');

		// Further streaming updates do not queue a second cycle.
		const queued = fake.userMessages.length;
		await fake.fire('message_update', fakeCtx.ctx);
		expect(fake.userMessages.length).toBe(queued);
	});

	test('aborted turn: Escape pauses the loop immediately, even mid-cycle; a typed message resumes it', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);

		await startLoop(fake, fakeCtx);

		await writeFile(autoFile(), RALPH_V2_TASK_ONE_DONE);
		fakeCtx.usagePercent.value = 10;
		await fake.fire('agent_settled', fakeCtx.ctx);
		const queuedCount = fake.userMessages.length;
		expect(fake.userMessages.at(-1)?.text).toContain('completion log');

		// The user aborts (Escape) the recording turn.
		await fake.fire('message_end', fakeCtx.ctx, { message: { role: 'assistant', stopReason: 'aborted' } });
		await fake.fire('agent_settled', fakeCtx.ctx);
		await flush();

		// The loop pauses: no re-sent recording prompt and no fresh iteration.
		expect(fake.userMessages.length).toBe(queuedCount);
		expect(statusLine(fakeCtx.widgets)).toContain('Ralph: paused');

		// A later settle (e.g. user chat) must not resume or cycle.
		await fake.fire('agent_settled', fakeCtx.ctx);
		await flush();
		expect(fake.userMessages.length).toBe(queuedCount);
		expect(statusLine(fakeCtx.widgets)).toContain('Ralph: paused');

		// A typed message resumes: it re-sends the interrupted recording prompt
		// (as the transform) with the user's extra info.
		const transform = (await fake.fire('input', fakeCtx.ctx, {
			text: 'use bun test',
			source: 'interactive'
		})) as { action: string; text: string } | undefined;
		expect(fake.userMessages.length).toBe(queuedCount);
		expect(transform?.action).toBe('transform');
		expect(transform?.text).toContain('completion log');
		expect(transform?.text).toContain('use bun test');
		expect(statusLine(fakeCtx.widgets)).toContain('recording');
	});

	test('aborted over-budget run: Escape pauses the loop AND queues the finish-up cycle', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);

		await startLoop(fake, fakeCtx);

		// The run crosses the 50% threshold and the user aborts it (Escape).
		fakeCtx.usagePercent.value = 55;
		await fake.fire('message_end', fakeCtx.ctx, { message: { role: 'assistant', stopReason: 'aborted' } });
		await fake.fire('agent_settled', fakeCtx.ctx);
		await flush();

		// Paused — and the finish-up is queued as durable state, with no prompt:
		// an abort suppresses queued followUps, so none may be sent here.
		expect(statusLine(fakeCtx.widgets)).toContain('Ralph: paused');
		expect((fake.entries.filter((e) => e.customType === 'ralph-loop-state') as Array<{ data: Record<string, unknown> }>).at(-1)!.data).toMatchObject({
			paused: true,
			cycleQueued: true,
			cycleReason: 'context-limit'
		});
		expect(fake.userMessages.length).toBe(1); // iteration prompt only
		expect(fakeCtx.notifications.some((n) => n.message.includes('over budget'))).toBe(true);

		// Resuming re-runs the recording turn (with the user's extra info), not
		// the interrupted iteration — the context must not keep growing.
		const transform = (await fake.fire('input', fakeCtx.ctx, {
			text: 'finish the checkpoint',
			source: 'interactive'
		})) as { action: string; text: string } | undefined;
		expect(transform?.action).toBe('transform');
		expect(transform?.text).toContain('Finish up now');
		expect(transform?.text).toContain('finish the checkpoint');

		// The recording turn settles: the fresh iteration starts from the cut.
		await fake.fire('message_end', fakeCtx.ctx, { message: { role: 'assistant', stopReason: 'stop' } });
		fakeCtx.usagePercent.value = 10;
		await fake.fire('agent_settled', fakeCtx.ctx);
		await flush();
		expect(statusLine(fakeCtx.widgets)).toContain('iteration 2/10');
	});

	test('blocked settle over budget: the finish-up is queued and steered in when the decision resolves', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);

		await startLoop(fake, fakeCtx);

		// The model asks a decision question; the turn terminates.
		const ask = fake.tools.get('ralph_request_decision') as { execute: (id: string, p: unknown, s?: unknown, u?: unknown, c?: unknown) => Promise<unknown> };
		await ask.execute('t', { question: 'Which approach?' }, undefined, undefined, fakeCtx.ctx);
		expect(statusLine(fakeCtx.widgets)).toContain('waiting');

		// The blocked turn settles while the context is over budget.
		fakeCtx.usagePercent.value = 55;
		await fake.fire('agent_settled', fakeCtx.ctx);
		await flush();

		// Still waiting for the decision — but the finish-up is queued as
		// durable state, with no prompt: it must not leak into the decision
		// discussion.
		expect(statusLine(fakeCtx.widgets)).toContain('waiting');
		expect((fake.entries.filter((e) => e.customType === 'ralph-loop-state') as Array<{ data: Record<string, unknown> }>).at(-1)!.data).toMatchObject({
			blocked: true,
			cycleQueued: true,
			cycleReason: 'context-limit'
		});
		expect(fake.userMessages.length).toBe(1); // iteration prompt only

		// A later blocked settle must not queue a second cycle.
		await fake.fire('agent_settled', fakeCtx.ctx);
		await flush();
		expect(statusLine(fakeCtx.widgets)).toContain('waiting');

		// The user's answer is transformed into the decision-clarification
		// message; the recording prompt is not mixed in.
		const transform = (await fake.fire('input', fakeCtx.ctx, {
			text: 'approach B',
			source: 'interactive'
		})) as { action: string; text: string } | undefined;
		expect(transform?.text).toContain('pending this decision');
		expect(transform?.text).not.toContain('Finish up now');

		// The model resolves the decision: the recording is steered into the
		// now-unblocked running turn, like the mid-turn budget intercept.
		const resolve = fake.tools.get('ralph_resolve_decision') as typeof ask;
		await resolve.execute('t', { resolution: 'approach B' }, undefined, undefined, fakeCtx.ctx);
		expect(fake.userMessages.at(-1)?.text).toContain('Finish up now');
		expect(fake.userMessages.at(-1)?.options).toEqual({ triggerTurn: true, deliverAs: 'steer' });

		// The model records and stops; the fresh iteration starts from the cut.
		await fake.fire('message_end', fakeCtx.ctx, { message: { role: 'assistant', stopReason: 'stop' } });
		fakeCtx.usagePercent.value = 10;
		await fake.fire('agent_settled', fakeCtx.ctx);
		await flush();
		expect(statusLine(fakeCtx.widgets)).toContain('iteration 2/10');
	});

	test('paused settle over budget: the finish-up is queued, the loop stays paused', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);

		await startLoop(fake, fakeCtx);

		// Escape pauses the loop (below budget: nothing is queued).
		await fake.fire('message_end', fakeCtx.ctx, { message: { role: 'assistant', stopReason: 'aborted' } });
		await fake.fire('agent_settled', fakeCtx.ctx);
		await flush();
		expect(statusLine(fakeCtx.widgets)).toContain('Ralph: paused');
		expect(fake.userMessages.length).toBe(1);

		// A settle lands while paused with the context over budget (e.g. a
		// background run finishing): the finish-up is queued, no prompt, and the
		// loop stays paused.
		fakeCtx.usagePercent.value = 55;
		await fake.fire('agent_settled', fakeCtx.ctx);
		await flush();
		expect(statusLine(fakeCtx.widgets)).toContain('Ralph: paused');
		expect((fake.entries.filter((e) => e.customType === 'ralph-loop-state') as Array<{ data: Record<string, unknown> }>).at(-1)!.data).toMatchObject({
			paused: true,
			cycleQueued: true,
			cycleReason: 'context-limit'
		});
		expect(fake.userMessages.length).toBe(1);
	});

	test('aborted tool call: Escape during a tool call pauses the loop; a typed message resumes the iteration', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);

		await startLoop(fake, fakeCtx);

		// The assistant requests a tool call, then the user presses Escape while
		// it runs: the run's abort signal fires, the tool ends as an error, and
		// the run settles without an 'aborted' assistant message.
		await fake.fire('message_end', fakeCtx.ctx, { message: { role: 'assistant', stopReason: 'toolUse' } });
		fakeCtx.abortRun();
		await fake.fire('tool_execution_end', fakeCtx.ctx, {
			isError: true,
			result: { content: [{ type: 'text', text: 'Operation aborted' }] }
		});
		await fake.fire('agent_settled', fakeCtx.ctx);
		await flush();

		// No cycle or fresh iteration: the loop is paused.
		expect(fake.userMessages.length).toBe(1);
		expect(statusLine(fakeCtx.widgets)).toContain('Ralph: paused');

		// A typed message resumes without a pending cycle: the transform
		// continues the current iteration with the user's extra info.
		const transform = (await fake.fire('input', fakeCtx.ctx, {
			text: 'focus on the parser first',
			source: 'interactive'
		})) as { action: string; text: string } | undefined;
		expect(fake.userMessages.length).toBe(1);
		expect(transform?.action).toBe('transform');
		expect(transform?.text).toContain('this message resumes it');
		expect(transform?.text).toContain('focus on the parser first');
	});

	test('failing tool whose output mentions "abort" does not pause the loop on a clean finish', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);

		await startLoop(fake, fakeCtx);

		// A tool fails (e.g. a grep with no match) and its output merely
		// *contains* the word "abort" (file names). No Escape was pressed: the
		// run signal stays un-aborted and the run finishes cleanly.
		await fake.fire('message_end', fakeCtx.ctx, { message: { role: 'assistant', stopReason: 'toolUse' } });
		await fake.fire('tool_execution_end', fakeCtx.ctx, {
			isError: true,
			result: {
				content: [{ type: 'text', text: 'abort-signals.ts abort.ts\npackages/ai/package.json: no match' }]
			}
		});
		await fake.fire('message_end', fakeCtx.ctx, { message: { role: 'assistant', stopReason: 'stop' } });
		await fake.fire('agent_settled', fakeCtx.ctx);
		await flush();

		// The clean finish wins: the loop keeps running, no pause notice.
		expect(statusLine(fakeCtx.widgets)).not.toContain('paused');
		expect(fake.userMessages.length).toBe(1);
	});

	test('typing while paused resumes the loop: the message is extra info', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);

		await startLoop(fake, fakeCtx);

		// Pause the loop with Escape.
		await fake.fire('message_end', fakeCtx.ctx, { message: { role: 'assistant', stopReason: 'aborted' } });
		await fake.fire('agent_settled', fakeCtx.ctx);
		await flush();
		expect(statusLine(fakeCtx.widgets)).toContain('Ralph: paused');
		// A persistent hint widget offers the explicit alternatives.
		expect(fakeCtx.widgets.get('ralph-paused')).toBeDefined();

		// /ralph status names the paused state AND the rollover-limit progress.
		await fake.commands.get('ralph')!.handler('status', fakeCtx.ctx);
		const pausedStatus = fakeCtx.notifications.at(-1)?.message ?? '';
		expect(pausedStatus).toContain('Ralph loop is paused — /ralph resume or type a message to continue');
		expect(pausedStatus).toMatch(ROLLOVER_PROGRESS_PATTERN);

		// The user types a message: it resumes the loop as extra info — no
		// separate loop prompt is sent, the typed message carries it.
		const before = fake.userMessages.length;
		const transform = (await fake.fire('input', fakeCtx.ctx, {
			text: 'add a test for the parser',
			source: 'interactive'
		})) as { action: string; text: string } | undefined;
		expect(fake.userMessages.length).toBe(before);
		expect(transform?.action).toBe('transform');
		expect(transform?.text).toContain('this message resumes it');
		expect(transform?.text).toContain('add a test for the parser');
		// The loop is unpaused: the hint widget is gone.
		expect(statusLine(fakeCtx.widgets)).not.toContain('paused');
		expect(fakeCtx.widgets.get('ralph-paused')).toBeUndefined();

		// The resumed turn settles: the loop keeps running (no cycle was
		// due, so nothing extra is queued).
		await fake.fire('message_end', fakeCtx.ctx, { message: { role: 'assistant', stopReason: 'stop' } });
		await fake.fire('agent_settled', fakeCtx.ctx);
		await flush();
		expect(fake.userMessages.length).toBe(before);
		expect(statusLine(fakeCtx.widgets)).not.toContain('paused');
	});

	test('typing while the loop is running passes through untransformed', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);

		await startLoop(fake, fakeCtx);

		// No pause, no blocked decision: the input handler must not rewrite it.
		const transform = await fake.fire('input', fakeCtx.ctx, {
			text: 'steer me left',
			source: 'interactive'
		});
		expect(transform).toBeUndefined();
	});

	test('typing while paused with a pending cycle resumes; the recording prompt carries the extra info', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);

		await startLoop(fake, fakeCtx);

		await writeFile(autoFile(), RALPH_V2_TASK_ONE_DONE);
		fakeCtx.usagePercent.value = 10;
		await fake.fire('agent_settled', fakeCtx.ctx);
		const queuedCount = fake.userMessages.length;
		expect(fake.userMessages.at(-1)?.text).toContain('completion log');

		// Escape during the recording turn pauses with the cycle still pending.
		await fake.fire('message_end', fakeCtx.ctx, { message: { role: 'assistant', stopReason: 'aborted' } });
		await fake.fire('agent_settled', fakeCtx.ctx);
		await flush();
		expect(statusLine(fakeCtx.widgets)).toContain('Ralph: paused');

		// Typing resumes the loop: the interrupted recording turn is re-sent
		// (as the transform) with the user's extra info.
		const transform = (await fake.fire('input', fakeCtx.ctx, {
			text: 'note: use bun test',
			source: 'interactive'
		})) as { action: string; text: string } | undefined;
		expect(fake.userMessages.length).toBe(queuedCount);
		expect(transform?.action).toBe('transform');
		expect(transform?.text).toContain('completion log');
		expect(transform?.text).toContain('note: use bun test');
		expect(statusLine(fakeCtx.widgets)).toContain('recording');
	});

	test('stopping mode: a completed task is recorded before the loop stops', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);

		await startLoop(fake, fakeCtx);

		// The loop is running a turn when the user requests a stop.
		fakeCtx.idle.value = false;
		const ralph = fake.commands.get('ralph')!;
		await ralph.handler('stop', fakeCtx.ctx);
		expect(statusLine(fakeCtx.widgets)).toContain('stopping');

		// The iteration completes task one and settles with low context usage.
		await writeFile(autoFile(), RALPH_V2_TASK_ONE_DONE);
		fakeCtx.usagePercent.value = 10;
		await fake.fire('agent_settled', fakeCtx.ctx);
		await flush();

		// The completion is recorded first (dedicated recording turn), not skipped.
		expect(statusLine(fakeCtx.widgets)).toContain('recording');
		expect(fake.userMessages.at(-1)?.text).toContain('completion log');
		const count = fake.userMessages.length;

		// Once the recording turn settles, the loop stops — no fresh iteration.
		await fake.fire('message_end', fakeCtx.ctx, { message: { role: 'assistant', stopReason: 'stop' } });
		await fake.fire('agent_settled', fakeCtx.ctx);
		await flush();
		expect(statusLine(fakeCtx.widgets)).toContain('Ralph: off');
		expect(fake.userMessages.length).toBe(count);
	});

	test('stopping mode: an over-budget iteration checkpoints before the loop stops', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);

		await startLoop(fake, fakeCtx);

		fakeCtx.idle.value = false;
		const ralph = fake.commands.get('ralph')!;
		await ralph.handler('stop', fakeCtx.ctx);
		expect(statusLine(fakeCtx.widgets)).toContain('stopping');

		// The iteration settles at/above the 50% threshold.
		fakeCtx.usagePercent.value = 55;
		await fake.fire('agent_settled', fakeCtx.ctx);
		await flush();

		// The finish-up is recorded before the loop ends.
		expect(statusLine(fakeCtx.widgets)).toContain('finishing');
		expect(fake.userMessages.at(-1)?.text).toContain('Finish up now');
		const count = fake.userMessages.length;

		await fake.fire('message_end', fakeCtx.ctx, { message: { role: 'assistant', stopReason: 'stop' } });
		await fake.fire('agent_settled', fakeCtx.ctx);
		await flush();
		expect(statusLine(fakeCtx.widgets)).toContain('Ralph: off');
		expect(fake.userMessages.length).toBe(count);
	});

	test('stopping mode with a pending cycle: stops after recording, no fresh iteration', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);

		await startLoop(fake, fakeCtx);

		// A cycle is queued (over-budget settle) and the user requests a stop
		// while the recording turn is about to run.
		fakeCtx.usagePercent.value = 55;
		await fake.fire('agent_settled', fakeCtx.ctx);
		await flush();
		expect(statusLine(fakeCtx.widgets)).toContain('finishing');

		fakeCtx.idle.value = false;
		const ralph = fake.commands.get('ralph')!;
		await ralph.handler('stop', fakeCtx.ctx);
		// The in-progress recording turn is still shown; the stop applies after it.
		expect(statusLine(fakeCtx.widgets)).toContain('finishing');

		// The recording turn settles: the loop must stop, not start a fresh
		// iteration (which would carry stopRequested over and auto-cycle forever).
		await fake.fire('message_end', fakeCtx.ctx, { message: { role: 'assistant', stopReason: 'stop' } });
		await fake.fire('agent_settled', fakeCtx.ctx);
		await flush();
		expect(statusLine(fakeCtx.widgets)).toContain('Ralph: off');
		expect(fake.userMessages.length).toBe(2); // iteration prompt + checkpoint prompt only
	});

	test('stop --force: stops a paused loop with a pending cycle immediately', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);

		await startLoop(fake, fakeCtx);

		// A cycle is queued (over-budget settle) and the recording turn is
		// aborted (Escape): the loop is paused with the cycle still pending.
		fakeCtx.usagePercent.value = 55;
		await fake.fire('agent_settled', fakeCtx.ctx);
		await flush();
		expect(statusLine(fakeCtx.widgets)).toContain('finishing');
		await fake.fire('message_end', fakeCtx.ctx, { message: { role: 'assistant', stopReason: 'aborted' } });
		await fake.fire('agent_settled', fakeCtx.ctx);
		await flush();
		expect(statusLine(fakeCtx.widgets)).toContain('Ralph: paused');

		// A normal stop can never complete while paused (the settle handler
		// returns before processing stopRequested); force stops it now.
		const ralph = fake.commands.get('ralph')!;
		await ralph.handler('stop --force', fakeCtx.ctx);
		expect(statusLine(fakeCtx.widgets)).toContain('Ralph: off');
		expect(fakeCtx.notifications.at(-1)?.message).toBe('Ralph loop stopped (forced)');
		expect(fakeCtx.abortCalls.value).toBe(0); // idle: nothing to abort

		// The aborted recording turn's settle must not restart the loop.
		const count = fake.userMessages.length;
		await fake.fire('agent_settled', fakeCtx.ctx);
		await flush();
		expect(statusLine(fakeCtx.widgets)).toContain('Ralph: off');
		expect(fake.userMessages.length).toBe(count);
	});

	test('stop --force: aborts the in-flight run and stops immediately', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);

		await startLoop(fake, fakeCtx);

		// The loop is running a turn when the user force-stops.
		fakeCtx.idle.value = false;
		const ralph = fake.commands.get('ralph')!;
		await ralph.handler('stop --force', fakeCtx.ctx);
		expect(statusLine(fakeCtx.widgets)).toContain('Ralph: off');
		expect(fakeCtx.notifications.at(-1)?.message).toBe('Ralph loop stopped (forced)');
		expect(fakeCtx.abortCalls.value).toBe(1);

		// The aborted run settles: no recording turn, no fresh iteration.
		fakeCtx.idle.value = true;
		await fake.fire('message_end', fakeCtx.ctx, { message: { role: 'assistant', stopReason: 'aborted' } });
		await fake.fire('agent_settled', fakeCtx.ctx);
		await flush();
		expect(statusLine(fakeCtx.widgets)).toContain('Ralph: off');
		expect(fake.userMessages.length).toBe(1); // the original iteration prompt only
	});

	test('stop --force: drops a pending cycle without a fresh iteration', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);

		await startLoop(fake, fakeCtx);

		// A cycle is queued (over-budget settle); the recording turn has
		// been sent but not settled yet.
		fakeCtx.usagePercent.value = 55;
		await fake.fire('agent_settled', fakeCtx.ctx);
		await flush();
		expect(statusLine(fakeCtx.widgets)).toContain('finishing');
		expect(fake.userMessages.at(-1)?.text).toContain('Finish up now');

		const ralph = fake.commands.get('ralph')!;
		await ralph.handler('stop --force', fakeCtx.ctx);
		expect(statusLine(fakeCtx.widgets)).toContain('Ralph: off');

		// The recording turn settles: the loop stays off, no fresh iteration.
		const count = fake.userMessages.length;
		await fake.fire('message_end', fakeCtx.ctx, { message: { role: 'assistant', stopReason: 'stop' } });
		await fake.fire('agent_settled', fakeCtx.ctx);
		await flush();
		expect(statusLine(fakeCtx.widgets)).toContain('Ralph: off');
		expect(fake.userMessages.length).toBe(count);
	});

	test('stop rejects unknown arguments', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);

		await startLoop(fake, fakeCtx);
		const ralph = fake.commands.get('ralph')!;
		await ralph.handler('stop --bogus', fakeCtx.ctx);
		expect(fakeCtx.notifications.at(-1)?.message).toBe('Usage: /ralph stop [--force]');
		expect(statusLine(fakeCtx.widgets)).not.toContain('Ralph: off');
		await ralph.handler('stop --force extra', fakeCtx.ctx);
		expect(fakeCtx.notifications.at(-1)?.message).toBe('Usage: /ralph stop [--force]');
		expect(statusLine(fakeCtx.widgets)).not.toContain('Ralph: off');
	});

	test('stops the loop when a context-limit cycle would exceed the maximum iterations', async () => {
		await writeFile(
			join(dir, '.pi', 'ralph-loop.json'),
			`${JSON.stringify({ contextThresholds: {}, dndMode: false, maxIterations: 2 }, null, '\t')}\n`
		);
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);

		await startLoop(fake, fakeCtx);
		expect(statusLine(fakeCtx.widgets)).toContain('iteration 1/2');

		// First context-limit cycle reaches iteration 2 (allowed).
		fakeCtx.usagePercent.value = 55;
		await fake.fire('agent_settled', fakeCtx.ctx);
		await fake.fire('agent_settled', fakeCtx.ctx);
		await flush();
		expect(statusLine(fakeCtx.widgets)).toContain('iteration 2/2');

		// Second context-limit cycle would reach iteration 3: the loop stops.
		await fake.fire('agent_settled', fakeCtx.ctx);
		await fake.fire('agent_settled', fakeCtx.ctx);
		await flush();

		expect(statusLine(fakeCtx.widgets)).toContain('Ralph: off');
		expect(fakeCtx.notifications.some((n) => n.message.includes('maximum of 2 iterations'))).toBe(true);
	});

	test('stops the loop when a task completes at the maximum iterations', async () => {
		await writeFile(
			join(dir, '.pi', 'ralph-loop.json'),
			`${JSON.stringify({ contextThresholds: {}, dndMode: false, maxIterations: 1 }, null, '\t')}\n`
		);
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);

		await startLoop(fake, fakeCtx);
		expect(statusLine(fakeCtx.widgets)).toContain('iteration 1/1');

		await writeFile(autoFile(), RALPH_V2_TASK_ONE_DONE);
		fakeCtx.usagePercent.value = 10;
		await fake.fire('agent_settled', fakeCtx.ctx);
		await flush();
		expect(fake.userMessages.at(-1)?.text).toContain('Record the progress');
		await fake.fire('agent_settled', fakeCtx.ctx);
		await flush();
		expect(statusLine(fakeCtx.widgets)).toContain('Ralph: off');
		expect(fakeCtx.notifications.some(n => n.message.includes('maximum of 1'))).toBe(true);
	});

	test('status bar is populated after every transition', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);

		const transitions: Array<() => Promise<void>> = [
			async () => {
				await startLoop(fake, fakeCtx);
			},
			async () => {
				fakeCtx.usagePercent.value = 55;
				await fake.fire('agent_settled', fakeCtx.ctx);
			},
			async () => {
				await fake.fire('agent_settled', fakeCtx.ctx);
				await flush();
			},
			async () => {
				await writeFile(autoFile(), RALPH_V2_TASK_ONE_DONE);
				fakeCtx.usagePercent.value = 10;
				await fake.fire('agent_settled', fakeCtx.ctx);
			},
			async () => {
				await fake.fire('agent_settled', fakeCtx.ctx);
				await flush();
			}
		];

		const expected = [
			'iteration 1/10',
			'finishing',
			'iteration 2/10',
			'recording',
			'iteration 3/10'
		];

		for (let index = 0; index < transitions.length; index += 1) {
			await transitions[index]!();
			const status = statusLine(fakeCtx.widgets);
			expect(status.startsWith('Ralph:')).toBe(true);
			expect(status.length).toBeGreaterThan('Ralph:'.length);
			expect(status).toContain(expected[index]!);
		}
	});
});

// --- SQLite-backed (ralph-format) backlogs ----------------------------------------

const RALPH_MD = `# Demo backlog

## Ralph loop protocol

1. Read the spec before every iteration.

## Priority 0 — foundation

- [ ] **P0.1 Establish a clean local developer contract.**
  - Replace the starter README.
  - Acceptance: a new developer can install dependencies.

- [ ] **P0.2 Remove starter/demo surfaces.**
  - Remove demo routes.

- [x] **P0.3 Add sign-in.**
  - Build product routes.

## Completion log

- 2026-08-10 **P0.3** — Built the sign-in route. Verified: bun test.
`;

async function importTodo(fake: ReturnType<typeof createFakePi>, fakeCtx: FakeCtx, args: string) {
	const ralph = fake.commands.get('ralph')!;
	await ralph.handler(args, fakeCtx.ctx);
}

/** Run the /ralph new subcommand. */
async function runNew(fake: ReturnType<typeof createFakePi>, fakeCtx: FakeCtx, args = '') {
	const ralph = fake.commands.get('ralph')!;
	await ralph.handler(args ? `new ${args}` : 'new', fakeCtx.ctx);
}

/** Run the /ralph rollover subcommand. */
async function runRollover(fake: ReturnType<typeof createFakePi>, fakeCtx: FakeCtx, args = '') {
	const ralph = fake.commands.get('ralph')!;
	await ralph.handler(args ? `rollover ${args}` : 'rollover', fakeCtx.ctx);
}

/** The last persisted ralph state entry in the fake session. */
const lastState = (fake: ReturnType<typeof createFakePi>) =>
	(fake.entries.filter((e) => (e as { customType?: string }).customType === 'ralph-loop-state') as Array<{
		data: Record<string, unknown>;
	}>).at(-1)?.data;

/** The ralph file of another (source) session in the fake agent directory. */
const srcSessionFile = (id: string) => join(agentDir, 'ralph', `${id}.db`);
/** Create a source session's ralph file with the given tasks/goal. */
function seedSourceSession(id: string, build: (b: Backlog) => void) {
	const b = Backlog.empty();
	build(b);
	b.save(srcSessionFile(id));
	return b;
}

describe('ralph-loop extension (SQLite-backed ralph format)', () => {
	beforeEach(async () => {
		await writeFile(join(dir, 'TODO.md'), RALPH_MD);
	});

	test('/ralph import converts a Markdown backlog and tracks its source', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });

		await importTodo(fake, fakeCtx, 'import TODO.md');
		const imported = readBacklog();
		expect(imported.sources()).toEqual(['TODO.md']);
		expect(imported.listTasks().find((t) => t.title === 'Establish a clean local developer contract.')?.category).toBe('General');
		expect(imported.listTasks().find((t) => t.title === 'Add sign-in.')?.done).toBe(true);
		expect(imported.counts()).toEqual({ open: 2, total: 3, completed: 1 });
		expect(imported.listLogEntries().map((e) => [e.taskId, e.date])).toEqual([[3, '2026-08-10']]);
		expect(fakeCtx.notifications.at(-1)?.message).toContain('Imported 3 tasks (2 open)');

		// Importing the same file again is refused: the source is recorded.
		fakeCtx.notifications.length = 0;
		await importTodo(fake, fakeCtx, 'import TODO.md');
		expect(fakeCtx.notifications.at(-1)?.message).toContain('already imported into');

		// --force does not bypass the duplicate-source guard either.
		fakeCtx.notifications.length = 0;
		await importTodo(fake, fakeCtx, 'import TODO.md --force');
		expect(fakeCtx.notifications.at(-1)?.message).toContain('already imported into');
	});

	test('/ralph import treats ralph-format files as sources and rejects ralph content in .md', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });

		// A missing ralph source is an error (not a Markdown rejection).
		fakeCtx.notifications.length = 0;
		await importTodo(fake, fakeCtx, 'import TODO.ralph');
		expect(fakeCtx.notifications.at(-1)?.message).toContain('No ralph backlog at');

		// A real ralph-format .ralph file is imported (open tasks by default),
		// preserving each task's own category.
		const source = Backlog.empty();
		source.addTask({ title: 'Carried task', category: 'work' });
		source.addTask({ title: 'Carried done', category: 'work' });
		source.complete('2');
		source.save(join(dir, 'OTHER.ralph'));
		fakeCtx.notifications.length = 0;
		await importTodo(fake, fakeCtx, 'import OTHER.ralph');
		expect(fakeCtx.notifications.at(-1)?.message).toContain('Imported 1 task');
		const imported = readBacklog();
		expect(imported.listTasks().find((t) => t.title === 'Carried task')?.category).toBe('work');
		expect(imported.counts()).toEqual({ open: 1, total: 1, completed: 0 });

		// ralph-format content in a .md file is still rejected as input.
		await writeFile(join(dir, 'OTHER.md'), renderFile());
		fakeCtx.notifications.length = 0;
		await importTodo(fake, fakeCtx, 'import OTHER.md');
		expect(fakeCtx.notifications.at(-1)?.message).toContain('already a ralph-format backlog');
	});

	test('/ralph import merges multiple todo files with categories and blocks duplicate sources', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });

		const otherMd = `# Other backlog

## Priority 1 — features

- [ ] **Q1.1 Ship export.**
`;
		await writeFile(join(dir, 'FEATURES.md'), otherMd);

		await importTodo(fake, fakeCtx, 'import TODO.md --category alpha');
		fakeCtx.notifications.length = 0;
		await importTodo(fake, fakeCtx, 'import FEATURES.md --category beta');
		expect(fakeCtx.notifications.at(-1)?.message).toContain('Merged 1 task');

		const merged = readBacklog();
		expect(merged.sources()).toEqual(['TODO.md', 'FEATURES.md']);
		// Both files' tasks are present, stamped with their import categories.
		expect(merged.listTasks().find((t) => t.title === 'Establish a clean local developer contract.')?.category).toBe('alpha');
		expect(merged.listTasks().find((t) => t.title === 'Ship export.')?.category).toBe('beta');
		expect(merged.counts()).toEqual({ open: 3, total: 4, completed: 1 });

		// Re-importing the same file is refused (source is tracked).
		fakeCtx.notifications.length = 0;
		await importTodo(fake, fakeCtx, 'import FEATURES.md --category beta');
		expect(fakeCtx.notifications.at(-1)?.message).toContain('already imported into');
	});

	test('/ralph import always targets the session ralph file and prompts only for the category', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });

		const emailMd = `# Email backlog\n\n## Priority 1 — email\n\n- [ ] **E1.1 Fetch mail.**\n`;
		await writeFile(join(dir, 'TODO_EMAIL.md'), emailMd);

		// First import: empty answer accepts the suggested category.
		fakeCtx.inputQueue.push('');
		await importTodo(fake, fakeCtx, 'import TODO.md');
		expect(fakeCtx.inputPrompts).toEqual([{ title: 'Category', placeholder: 'General' }]);
		expect(readBacklog().listTasks()).toHaveLength(3);

		// Second import: merges into the same session file; --category skips the prompt.
		fakeCtx.inputPrompts.length = 0;
		await importTodo(fake, fakeCtx, 'import TODO_EMAIL.md --category Email');
		expect(fakeCtx.inputPrompts).toEqual([]);
		const main = readBacklog();
		expect(main.listTasks().find((t) => t.title === 'Establish a clean local developer contract.')).toBeDefined();
		expect(main.listTasks().find((t) => t.title === 'Fetch mail.')?.category).toBe('Email');
		expect(main.sources()).toEqual(['TODO.md', 'TODO_EMAIL.md']);
	});

	test('/ralph import cancels when a prompt is dismissed', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });

		fakeCtx.inputQueue.push(undefined); // Escape on the category prompt
		await importTodo(fake, fakeCtx, 'import TODO.md');
		expect(fakeCtx.notifications.at(-1)?.message).toBe('Import cancelled');
		const ralph = await readFile(autoFile(), 'utf8').catch(() => undefined);
		expect(ralph).toBeUndefined();
	});

	test('/ralph import <session-id> imports open tasks, preserving categories', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });

		seedSourceSession('src-session', (b) => {
			b.addTask({ title: 'Open one', category: 'alpha' });
			b.addTask({ title: 'Open two', category: 'beta' });
			b.addTask({ title: 'Done one', category: 'alpha' });
			b.complete('3');
		});

		await importTodo(fake, fakeCtx, 'import src-session');
		expect(fakeCtx.notifications.at(-1)?.message).toContain('Imported 2 tasks');
		const imported = readBacklog();
		expect(imported.listTasks().find((t) => t.title === 'Open one')?.category).toBe('alpha');
		expect(imported.listTasks().find((t) => t.title === 'Open two')?.category).toBe('beta');
		expect(imported.listTasks().find((t) => t.title === 'Done one')).toBeUndefined();
		expect(imported.counts()).toEqual({ open: 2, total: 2, completed: 0 });
	});

	test('/ralph import <session-id> --all imports every task and its log entries', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });

		seedSourceSession('src-session', (b) => {
			b.addTask({ title: 'Open one', category: 'alpha' });
			b.addTask({ title: 'Done one', category: 'alpha' });
			b.complete('2');
			b.addLogEntry({ task: '2', note: 'Shipped it.' });
		});

		await importTodo(fake, fakeCtx, 'import src-session --all');
		expect(fakeCtx.notifications.at(-1)?.message).toContain('Imported 2 tasks');
		const imported = readBacklog();
		expect(imported.counts()).toEqual({ open: 1, total: 2, completed: 1 });
		const done = imported.listTasks().find((t) => t.title === 'Done one')!;
		expect(imported.listLogEntriesForTask(done.id)).toHaveLength(1);
	});

	test('/ralph import <session-id> --goal imports the goal only', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });

		seedSourceSession('src-session', (b) => {
			b.setGoal('Ship the rewrite');
			b.addTask({ title: 'A task', category: 'work' });
		});

		await importTodo(fake, fakeCtx, 'import src-session --goal');
		expect(fakeCtx.notifications.at(-1)?.message).toContain('Imported the goal');
		const imported = readBacklog();
		expect(imported.goal()?.body).toBe('Ship the rewrite');
		expect(imported.listTasks()).toHaveLength(0);
	});

	test('/ralph import <session-id> blocks duplicate sources and --force re-imports', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });

		seedSourceSession('src-session', (b) => {
			b.addTask({ title: 'Open one', category: 'work' });
		});

		await importTodo(fake, fakeCtx, 'import src-session');
		expect(fakeCtx.notifications.at(-1)?.message).toContain('Imported 1 task');

		fakeCtx.notifications.length = 0;
		await importTodo(fake, fakeCtx, 'import src-session');
		expect(fakeCtx.notifications.at(-1)?.message).toContain('already imported into');

		fakeCtx.notifications.length = 0;
		await importTodo(fake, fakeCtx, 'import src-session --force');
		expect(fakeCtx.notifications.at(-1)?.message).toContain('Imported 1 task');
		expect(readBacklog().counts().total).toBe(2);
	});

	test('/ralph import --goal refuses to replace an existing goal without --force', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });

		const current = Backlog.empty();
		current.setGoal('Existing goal');
		current.save(autoFile());
		seedSourceSession('src-session', (b) => b.setGoal('New goal'));

		fakeCtx.notifications.length = 0;
		await importTodo(fake, fakeCtx, 'import src-session --goal');
		expect(fakeCtx.notifications.at(-1)?.message).toContain('already has a goal');
		expect(readBacklog().goal()?.body).toBe('Existing goal');

		fakeCtx.notifications.length = 0;
		await importTodo(fake, fakeCtx, 'import src-session --goal --force');
		expect(readBacklog().goal()?.body).toBe('New goal');
	});

	test('/ralph import resolves a unique partial session id', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });

		seedSourceSession('abcdef12-unique', (b) => b.addTask({ title: 'From partial', category: 'work' }));

		await importTodo(fake, fakeCtx, 'import abcdef12');
		expect(fakeCtx.notifications.at(-1)?.message).toContain('Imported 1 task');
		expect(readBacklog().listTasks().find((t) => t.title === 'From partial')).toBeDefined();
	});

	test('/ralph import errors on an ambiguous or unknown session id', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });

		seedSourceSession('dup-one', (b) => b.addTask({ title: 'A', category: 'w' }));
		seedSourceSession('dup-two', (b) => b.addTask({ title: 'B', category: 'w' }));

		fakeCtx.notifications.length = 0;
		await importTodo(fake, fakeCtx, 'import dup-');
		expect(fakeCtx.notifications.at(-1)?.message).toContain('ambiguous session id');

		fakeCtx.notifications.length = 0;
		await importTodo(fake, fakeCtx, 'import no-such-session');
		expect(fakeCtx.notifications.at(-1)?.message).toContain('no session backlog found');
	});

	describe('/ralph new', () => {
		test('clones the goal and open tasks into a fresh session', async () => {
			const fake = createFakePi();
			extension(fake.pi as never);
			const fakeCtx = createFakeCtx(dir);
			await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });

			const current = Backlog.empty();
			current.setGoal('Ship the rewrite');
			current.addTask({ title: 'Open one', category: 'work' });
			current.addTask({ title: 'Done one', category: 'work' });
			current.complete('2');
			current.save(autoFile());

			await runNew(fake, fakeCtx);
			expect(fakeCtx.newSessionCalls).toHaveLength(1);
			expect(fakeCtx.newSessionCalls[0]!.parentSession).toBe(join(dir, 'session.jsonl'));

			const cloned = Backlog.open(join(agentDir, 'ralph', 'new-session-1.db'));
			expect(cloned.goal()?.body).toBe('Ship the rewrite');
			expect(cloned.listTasks()).toHaveLength(1);
			expect(cloned.listTasks()[0]!.title).toBe('Open one');
			expect(cloned.counts()).toEqual({ open: 1, total: 1, completed: 0 });

			// The original session's backlog is untouched.
			expect(readBacklog().counts()).toEqual({ open: 1, total: 2, completed: 1 });
			expect(fakeCtx.notifications.at(-1)?.message).toContain('New session: 1 open / 1 tasks');
		});

		test('--all clones every task and the goal', async () => {
			const fake = createFakePi();
			extension(fake.pi as never);
			const fakeCtx = createFakeCtx(dir);
			await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });

			const current = Backlog.empty();
			current.setGoal('Ship the rewrite');
			current.addTask({ title: 'Open one', category: 'work' });
			current.addTask({ title: 'Done one', category: 'work' });
			current.complete('2');
			current.save(autoFile());

			await runNew(fake, fakeCtx, '--all');
			const cloned = Backlog.open(join(agentDir, 'ralph', 'new-session-1.db'));
			expect(cloned.goal()?.body).toBe('Ship the rewrite');
			expect(cloned.counts()).toEqual({ open: 1, total: 2, completed: 1 });
		});

		test('with no backlog starts a clean session (no file created)', async () => {
			const fake = createFakePi();
			extension(fake.pi as never);
			const fakeCtx = createFakeCtx(dir);
			await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });

			await runNew(fake, fakeCtx);
			expect(fakeCtx.newSessionCalls).toHaveLength(1);
			expect(await readFile(join(agentDir, 'ralph', 'new-session-1.db'), 'utf8').catch(() => undefined)).toBeUndefined();
			expect(fakeCtx.notifications.at(-1)?.message).toContain('no open tasks or goal to clone');
		});

		test('waits for the run to finish', async () => {
			const fake = createFakePi();
			extension(fake.pi as never);
			const fakeCtx = createFakeCtx(dir);
			await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });
			fakeCtx.idle.value = false;

			await runNew(fake, fakeCtx);
			expect(fakeCtx.newSessionCalls).toHaveLength(0);
			expect(fakeCtx.notifications.at(-1)?.message).toContain('Wait for the current agent run to finish');
		});

		test('rejects unknown arguments', async () => {
			const fake = createFakePi();
			extension(fake.pi as never);
			const fakeCtx = createFakeCtx(dir);
			await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });

			await runNew(fake, fakeCtx, '--bogus');
			expect(fakeCtx.newSessionCalls).toHaveLength(0);
			expect(fakeCtx.notifications.at(-1)?.message).toContain('Usage: /ralph new [--all]');
		});
	});
	describe('/ralph rollover', () => {
		test('refuses without an active loop', async () => {
			const fake = createFakePi();
			extension(fake.pi as never);
			const fakeCtx = createFakeCtx(dir);
			await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });

			await runRollover(fake, fakeCtx);
			expect(fakeCtx.notifications.at(-1)?.message).toContain('No active Ralph loop');
			await runRollover(fake, fakeCtx, '--now');
			expect(fakeCtx.newSessionCalls).toHaveLength(0);
		});

		test('schedules for the next cycle boundary and --cancel unschedules', async () => {
			const fake = createFakePi();
			extension(fake.pi as never);
			const fakeCtx = createFakeCtx(dir);
			await writeFile(autoFile(), RALPH_V1);
			await startLoop(fake, fakeCtx);

			await runRollover(fake, fakeCtx);
			expect(lastState(fake)?.rolloverRequested).toBe(true);
			expect(fakeCtx.notifications.at(-1)?.message).toContain('Session rollover scheduled');

			// Scheduling twice does not stack.
			await runRollover(fake, fakeCtx);
			expect(fakeCtx.notifications.at(-1)?.message).toContain('already scheduled');

			await runRollover(fake, fakeCtx, '--cancel');
			expect(lastState(fake)?.rolloverRequested).toBe(false);
			expect(fakeCtx.notifications.at(-1)?.message).toContain('cancelled');

			// Cancelling without a schedule is a no-op notice.
			await runRollover(fake, fakeCtx, '--cancel');
			expect(fakeCtx.notifications.at(-1)?.message).toContain('No session rollover is scheduled');
		});

		test('--now rolls the loop over to a new session with the state carried', async () => {
			const fake = createFakePi();
			extension(fake.pi as never);
			const fakeCtx = createFakeCtx(dir);
			await writeFile(autoFile(), RALPH_V1);
			await startLoop(fake, fakeCtx);
			const before = readBacklog().counts();

			await runRollover(fake, fakeCtx, '--now');
			expect(fakeCtx.newSessionCalls).toHaveLength(1);
			expect(fakeCtx.newSessionCalls[0]!.parentSession).toBe(join(dir, 'session.jsonl'));

			// The new session's backlog is a wholesale copy of the old one, with
			// the old session's file recorded as a source (the lineage).
			const cloned = Backlog.open(join(agentDir, 'ralph', 'new-session-1.db'));
			expect(cloned.counts()).toEqual(before);
			expect(cloned.sources()).toContain(autoFile());
			// The old session's backlog is untouched.
			expect(readBacklog().counts()).toEqual(before);

			// The carried loop state: the old session's last entry is the
			// terminal one (the loop is handed off, not stopped in place), and
			// the new session's branch carries the enabled state on the new
			// session's ralph file with the continuedFrom lineage and the
			// carried iteration count.
			const terminal = lastState(fake)!
			expect(terminal.enabled).toBe(false);
			const carriedEntry = ((fakeCtx.branchEntries
				.filter((e) => (e as { customType?: string }).customType === 'ralph-loop-state') as Array<{
					data: Record<string, unknown>;
				}>).at(-1))?.data
			expect(carriedEntry?.enabled).toBe(true);
			expect(carriedEntry?.todoPath).toBe(join(agentDir, 'ralph', 'new-session-1.db'));
			expect(carriedEntry?.iteration).toBe(2);
			expect(carriedEntry?.rolloverRequested).toBe(false);
			expect(carriedEntry?.continuedFrom).toEqual({
				sessionId: 'test-session',
				sessionPath: join(dir, 'session.jsonl'),
				iteration: 2
			});

			// The fresh iteration prompt (delivered on the replacement context)
			// carries no continuation clause — the lineage stays out of the
			// prompt context (status bar and /ralph status show it).
			const prompt = fakeCtx.replacementMessages.at(-1)?.text ?? '';
			expect(prompt).toContain('Run the Ralph loop');
			expect(prompt).not.toContain('continues from session test-session');
			expect(prompt).not.toContain(join(dir, 'session.jsonl'));

			// The new session's status bar shows the continuation marker (the
			// rolled-over session's short id) for the life of the session.
			expect(statusLine(fakeCtx.widgets)).toContain('↩ test-ses');
			// /ralph status names the full lineage.
			const ralph = fake.commands.get('ralph')!;
			await ralph.handler('status', fakeCtx.ctx);
			expect(fakeCtx.notifications.at(-1)?.message).toContain(
				'continued from session test-session (iteration 2 carried over)'
			);
		});

		test('rollover does not carry temporary config-window settings into the next loop', async () => {
			const { fake, ui } = await freshLoop();
			const view = await openLoopSettings(fake, ui);
			for (const key of ['\r', '\r', '\x1b[B', '\x1b[B', '\x1b[B', '\x1b[B', '\r', '\x15', '7', '\r']) view.handleInput(key);
			expect(statusLine(ui.widgets)).toContain('iteration 1/7');
			await runRollover(fake, ui, '--now');
			const carried = (ui.branchEntries as { type: string; customType?: string; data?: unknown }[])
				.find(entry => entry.type === 'custom' && entry.customType === 'ralph-loop-state');
			expect(carried?.data).toMatchObject({ iteration: 2, maxIterations: 10 });
			expect(statusLine(ui.widgets)).toContain('iteration 2/10');
		});

		test('--now waits for the run to finish', async () => {
			const fake = createFakePi();
			extension(fake.pi as never);
			const fakeCtx = createFakeCtx(dir);
			await writeFile(autoFile(), RALPH_V1);
			await startLoop(fake, fakeCtx);
			fakeCtx.idle.value = false;

			await runRollover(fake, fakeCtx, '--now');
			expect(fakeCtx.newSessionCalls).toHaveLength(0);
			expect(fakeCtx.notifications.at(-1)?.message).toContain('Wait for the current agent run to finish');
		});

		test('a scheduled rollover dispatches the switch at the cycle boundary', async () => {
			const fake = createFakePi();
			extension(fake.pi as never);
			const fakeCtx = createFakeCtx(dir);
			await writeFile(autoFile(), RALPH_V1);
			await startLoop(fake, fakeCtx);
			await runRollover(fake, fakeCtx);

			// The model completes task one and settles; the recording turn settles:
			// the cycle boundary rolls over instead of cutting the context.
			await writeFile(autoFile(), RALPH_V2_TASK_ONE_DONE_LOGGED);
			fakeCtx.usagePercent.value = 10;
			await fake.fire('agent_settled', fakeCtx.ctx);
			await fake.fire('agent_settled', fakeCtx.ctx);
			await flush();

			expect(fakeCtx.compactCalls).toHaveLength(0);
			const dispatch = fake.userMessages.at(-1);
			expect(dispatch?.text).toBe('/ralph rollover --now');
			expect(dispatch?.options).toEqual({ expandPromptTemplates: true });
			// The same-session fresh-iteration prompt was NOT sent (only the start prompt).
			expect(fake.userMessages.filter((m) => m.text.includes('Run the Ralph loop')).length).toBe(1);
		});

		test('the opt-in slowness trigger dispatches a rollover at the cycle boundary', async () => {
			// A saved config with session rollover enabled and a low message limit.
			await writeFile(
				join(dir, '.pi', 'ralph-loop.json'),
				`${JSON.stringify({
					contextThresholds: {},
					dndMode: false,
					maxIterations: 10,
					rollover: { enabled: true, maxMB: 50, maxMessages: 10 }
				})}\n`
			);
			const fake = createFakePi();
			extension(fake.pi as never);
			const fakeCtx = createFakeCtx(dir);
			// A "heavy" transcript: the probe counts branch messages.
			for (let i = 0; i < 10; i += 1) {
				fakeCtx.branchEntries.push({ type: 'message', id: `heavy-${i}`, message: { role: 'user', content: 'x' } });
			}
			await writeFile(autoFile(), RALPH_V1);
			await startLoop(fake, fakeCtx);

			await writeFile(autoFile(), RALPH_V2_TASK_ONE_DONE_LOGGED);
			fakeCtx.usagePercent.value = 10;
			await fake.fire('agent_settled', fakeCtx.ctx);
			await fake.fire('agent_settled', fakeCtx.ctx);
			await flush();

			expect(fakeCtx.notifications.some((n) => n.message.includes('slowing down the UI'))).toBe(true);
			const dispatch = fake.userMessages.at(-1);
			expect(dispatch?.text).toBe('/ralph rollover --now');
		});

		test.each([true, false])('rollover preserves session overrides against saved config (DND: %s)', async (dnd) => {
			const fake = createFakePi();
			extension(fake.pi as never);
			const auto = dnd ? 'off' : 'on';
			const configPath = join(dir, '.pi', 'ralph-loop.json');
			const savedConfig = JSON.stringify({
				contextThresholds: {}, dndMode: !dnd, autoMode: dnd ? 'on' : 'off', maxIterations: 10
			});
			await writeFile(configPath, savedConfig);
			await writeFile(autoFile(), '# ralph v2\n\nG "Example goal" open\nGB\n  Finish the task.\n\nT 1 - "Finish the task."\n');
			const fakeCtx = createFakeCtx(dir);
			await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });
			const run = fake.commands.get('ralph')!.handler;
			await run('start --goal', fakeCtx.ctx);
			await run(`dnd ${dnd ? 'on' : 'off'}`, fakeCtx.ctx);
			await run(`auto ${auto}`, fakeCtx.ctx);
			await runRollover(fake, fakeCtx, '--now');
			expect(fakeCtx.newSessionCalls).toHaveLength(1);

			// This branch contains only setup entries, not the old session's commands.
			const continued = createFakePi();
			extension(continued.pi as never);
			for (const reason of ['new', 'resume'] as const) {
				await continued.fire('session_start', fakeCtx.ctx, { reason });
				const guidance = await continued.fire('before_agent_start', fakeCtx.ctx, { systemPrompt: 'Base' });
				expect(guidance).toMatchObject({ systemPrompt: expect.stringContaining(`Do Not Disturb ${dnd ? 'on' : 'off'} for this session`) });
			}
			await continued.commands.get('ralph')!.handler('auto', fakeCtx.ctx);
			expect(fakeCtx.notifications.at(-1)?.message).toBe(`Ralph auto mode ${dnd ? 'on' : 'off'} for this session.`);
			expect(await readFile(configPath, 'utf8')).toBe(savedConfig);
		});

		test('the rollover preserves the session’s model and thinking level', async () => {
			const fake = createFakePi();
			extension(fake.pi as never);
			const fakeCtx = createFakeCtx(dir);
			await writeFile(autoFile(), RALPH_V1);
			await startLoop(fake, fakeCtx);
			await runRollover(fake, fakeCtx, '--now');

			// The old session's selection is recorded on the new session's
			// branch (setup), so a later resume of the new session restores it
			// natively.
			const recorded = fakeCtx.branchEntries.filter(
				(e) => (e as { type?: string }).type !== 'custom'
			) as Array<Record<string, unknown>>;
			expect(recorded).toContainEqual({ type: 'model_change', provider: 'test', modelId: 'test-model' });
			expect(recorded).toContainEqual({ type: 'thinking_level_change', thinkingLevel: 'high' });

			// The new instance's session_start (re-issued by the host after
			// setup) applies the selection to the live runtime: the new session
			// starts on the configured defaults, not the old session's choice.
			fakeCtx.ctx.model = { provider: 'default', id: 'default-model', contextWindow: 100_000 };
			fakeCtx.ctx.thinkingLevel = 'medium';
			await fake.fire('session_start', fakeCtx.ctx, { reason: 'new' });
			expect(fake.setModelCalls).toEqual([{ provider: 'test', id: 'test-model', contextWindow: 100_000 }]);
			expect(fake.setThinkingLevelCalls).toEqual(['high']);

			// A resume that already carries the selection (pi restores it from
			// the branch once the session has messages) is a no-op.
			fakeCtx.ctx.model = { provider: 'test', id: 'test-model', contextWindow: 200_000 };
			fakeCtx.ctx.thinkingLevel = 'high';
			await fake.fire('session_start', fakeCtx.ctx, { reason: 'resume' });
			expect(fake.setModelCalls).toHaveLength(1);
			expect(fake.setThinkingLevelCalls).toHaveLength(1);
		});

		test('the rollover restore survives another extension resetting the model at session_start', async () => {
			// Live regression (session 01a18f20): a model-syncing extension
			// (qwen-reasoning) re-applies its default model on every
			// session_start; registered before ralph-loop, like global
			// extensions load before project extensions, and the runner awaits
			// each session_start handler in registration order — so its
			// model_change entry lands on the branch before ralph's restore
			// runs, and a restore that re-derives the selection from the
			// branch's latest model_change sees the wrong model and no-ops.
			const fake = createFakePi();
			const modelSync = (pi: {
				on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) => void;
				setModel: (model: { provider: string; id: string }) => Promise<boolean>;
			}) => {
				pi.on('session_start', (event: unknown) => {
					if ((event as { reason?: string }).reason !== 'new') return;
					return pi.setModel({ provider: 'default', id: 'default-model' });
				});
			};
			modelSync(fake.pi as never);
			extension(fake.pi as never);
			const fakeCtx = createFakeCtx(dir);
			// Wire the fake pi's model actions to the fake session like pi
			// does: a setModel records the selection on the branch and becomes
			// the live model (the old, decoupled fake hid exactly this).
			const realSetModel = fake.pi.setModel;
			fake.pi.setModel = (model: { provider: string; id: string; contextWindow?: number }) => {
				fakeCtx.branchEntries.push({ type: 'model_change', provider: model.provider, modelId: model.id });
				fakeCtx.ctx.model = { provider: model.provider, id: model.id, contextWindow: model.contextWindow ?? 100_000 };
				return realSetModel(model);
			};
			const realSetThinkingLevel = fake.pi.setThinkingLevel;
			fake.pi.setThinkingLevel = (level: string) => {
				fakeCtx.ctx.thinkingLevel = level;
				realSetThinkingLevel(level);
			};
			await writeFile(autoFile(), RALPH_V1);
			await startLoop(fake, fakeCtx);
			await runRollover(fake, fakeCtx, '--now');

			// The new runtime starts on the configured defaults (the sync
			// extension's session_start handler resets it again).
			fakeCtx.ctx.model = { provider: 'default', id: 'default-model', contextWindow: 100_000 };
			fakeCtx.ctx.thinkingLevel = 'medium';
			await fake.fire('session_start', fakeCtx.ctx, { reason: 'new' });

			// The carried selection must be the LAST setModel: the live model
			// after all session_start handlers have run.
			expect(fake.setModelCalls.at(-1)).toEqual({ provider: 'test', id: 'test-model', contextWindow: 100_000 });
			expect(fake.setThinkingLevelCalls.at(-1)).toBe('high');
		});

		test('a stored state with rollover fields restores (validation)', async () => {
			const fake = createFakePi();
			extension(fake.pi as never);
			const fakeCtx = createFakeCtx(dir);
			// The branch already carries a rolled-over state before the
			// session starts (the new session's file has the carried entry).
			fakeCtx.branchEntries.push({
				type: 'custom',
				customType: 'ralph-loop-state',
				data: {
					enabled: true,
					mode: 'tasks',
					todoPath: autoFile(),
					baseline: { ralph: true, completed: 0 },
					iteration: 7,
					taskIteration: 1,
					maxIterations: 20,
					contextThreshold: 0.8,
					dndMode: false,
					cycleQueued: false,
					cycleCheckpointing: false,
					stopRequested: false,
					paused: false,
					blocked: false,
					cycleOn: 'task',
					rolloverRequested: false,
					continuedFrom: { sessionId: 'old-session', sessionPath: '/old/session.jsonl', iteration: 7 }
				}
			});
			await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });

			// The restored state carries the iteration count (the session's saved
			// config — maxIterations 10 — wins over the carried 20).
			const status = statusLine(fakeCtx.widgets);
			expect(status).toContain('iteration 7/10');
		});
	});

	test('start with a ralph-format backlog uses the ralph_todo prompt and tool', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });
		await importTodo(fake, fakeCtx, 'import TODO.md');

		const ralph = fake.commands.get('ralph')!;
		await ralph.handler('start', fakeCtx.ctx);

		expect(fake.userMessages.length).toBe(1);
		expect(fake.userMessages[0].text).toContain('ralph_todo');
		expect(fake.userMessages[0].text).toContain('The backlog is accessible with the ralph_todo tool.');
		// The counter is completed + 1: task 3 is done, so the current task is 2 of 3.
		expect(statusLine(fakeCtx.widgets)).toContain('task: 2/3 (iteration 1)');
	});

	test('status counter is completed + 1, tracking work order (out-of-order completion)', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });
		// Tasks 1,2,4 done; tasks 3,5 open. Three tasks are complete, so the
		// counter is 4/5 even though the first open task is #3.
		await writeFile(
			autoFile(),
			'# ralph v2\n\nT 1 - "One"\nD 1\n\nT 2 - "Two"\nD 2\n\nT 3 - "Three"\n\nT 4 - "Four"\nD 4\n\nT 5 - "Five"\n'
		);

		const ralph = fake.commands.get('ralph')!;
		await ralph.handler('start', fakeCtx.ctx);

		expect(fake.userMessages.length).toBe(1);
		expect(statusLine(fakeCtx.widgets)).toContain('task: 4/5 (iteration 1)');
	});

	test('status counter marks the current task done when no open tasks remain', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });
		await importTodo(fake, fakeCtx, 'import TODO.md');

		const ralph = fake.commands.get('ralph')!;
		await ralph.handler('start', fakeCtx.ctx);
		expect(statusLine(fakeCtx.widgets)).toContain('task: 2/3 (iteration 1)');

		// Complete the two open tasks; the counter must flip to (done), not stay 3/3.
		const tool = fake.tools.get('ralph_todo') as {
			execute: (
				id: string,
				params: Record<string, unknown>,
				signal: unknown,
				onUpdate: unknown,
				ctx: unknown
			) => Promise<unknown>;
		};
		for (const task of ['1', '2']) {
			await tool.execute('t', { action: 'complete', task, note: 'Verified with bun test.' }, undefined, undefined, fakeCtx.ctx);
			fakeCtx.usagePercent.value = 10;
			if (task === '2') {
				// As soon as the last task completes the counter says done
				// instead of a misleading 3/3; the loop winds down (recording
				// the completion, then stopping on the finished backlog) at
				// the next settle.
				expect(statusLine(fakeCtx.widgets)).toMatch(/task: 3\/3 \(done\) \(iteration \d+\)/);
			}
			await fake.fire('agent_settled', fakeCtx.ctx);
			await flush();
		}
		// The finished backlog stops the loop once the recording turn settles.
		expect(statusLine(fakeCtx.widgets)).toContain('Ralph: off');
	});

	test('start --category scopes the backlog; a new category is created but must hold tasks', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });
		await importTodo(fake, fakeCtx, 'import TODO.md');

		// Give the tasks categories by editing the imported backlog directly.
		const withCategories = readBacklog();
		withCategories.updateTaskById(1, { category: 'dossier' });
		withCategories.updateTaskById(2, { category: 'dossier' });
		withCategories.updateTaskById(3, { category: 'auth' });
		withCategories.save(autoFile());

		const ralph = fake.commands.get('ralph')!;
		fakeCtx.notifications.length = 0;
		await ralph.handler('start --category nope', fakeCtx.ctx);
		expect(fake.userMessages.length).toBe(0);
		expect(fakeCtx.notifications.at(-1)?.message).toContain('category "nope" has no tasks');
		// The refused start leaves the session file untouched.
		expect(readBacklog().createdLists()).not.toContain('nope');

		fakeCtx.notifications.length = 0;
		await ralph.handler('start --category dossier', fakeCtx.ctx);
		expect(fake.userMessages.length).toBe(1);
		expect(fake.userMessages[0].text).toContain('category "dossier"');
		expect(statusLine(fakeCtx.widgets)).toContain('task: 1/2 (iteration 1)');
	});

	test('ralph_todo previews a scoped list without changing the model or expanded results', async () => {
		initTheme();
		const fake = createFakePi();
		extension(fake.pi as never);
		const ui = createFakeCtx(dir);
		await fake.fire('session_start', ui.ctx, { reason: 'startup' });
		await writeFile(autoFile(), '# ralph v2\n\nT 1 Other "Outside"\nT 2 Web "Finished"\nD 2\nT 3 Web "Checkout"\nT 4 Web "Receipt"\n');
		const tool = fake.tools.get('ralph_todo') as {
			execute: (...args: unknown[]) => Promise<{ content: { text: string }[] }>;
			renderResult: (result: unknown, options: { expanded: boolean }) => { render(width: number): string[] };
		};
		const read = (params: Record<string, unknown>) => tool.execute('t', { action: 'list', category: 'Web', ...params }, undefined, undefined, ui.ctx);
		const render = (result: unknown, expanded = false) => tool.renderResult(result, { expanded }).render(90).join('\n');
		const list = await read({});
		expect(render(list)).toBe('Ralph · 2 open · 1 completed · Web\n→ #2 Checkout');
		expect(list.content[0]!.text).toContain('3 Receipt');
		expect(list.content[0]!.text).not.toContain('Finished');
		expect(render(list, true)).toContain('Receipt');
		const verbose = await read({ verbose: true });
		expect(render(verbose)).toBe(render(list));
		expect(render(verbose, true)).toContain('Finished');
		expect(render(await read({ task: '1' }))).toBe('Task 1: Finished [x]');
		expect(render(await read({ action: 'search', query: 'Finished' }))).not.toContain('[x]');
	});

	test('ralph_todo tool completes, checkpoints, logs, and adds tasks in the file', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });
		await importTodo(fake, fakeCtx, 'import TODO.md');
		const ralph = fake.commands.get('ralph')!;
		await ralph.handler('start', fakeCtx.ctx);

		const tool = fake.tools.get('ralph_todo') as {
			execute: (
				id: string,
				params: Record<string, unknown>,
				signal: unknown,
				onUpdate: unknown,
				ctx: unknown
			) => Promise<{ content: Array<{ type: string; text: string }> }>;
		};
		expect(tool).toBeDefined();
		const run = (params: Record<string, unknown>) => tool.execute('t', params, undefined, undefined, fakeCtx.ctx);
		const file = () => readBacklog();

		// The compact list shows open tasks only; the recorded completion (P0.3) stays out.
		const list = await run({ action: 'list' });
		expect(list.content[0]!.text).toContain('Lists: General 2/3');
		expect(list.content[0]!.text).toContain('Establish a clean local developer contract.');
		expect(list.content[0]!.text).not.toContain('Built the sign-in route');

		// category filters the summary to one list.
		const scoped = await run({ action: 'list', category: 'General' });
		expect(scoped.content[0]!.text).toContain('category "General"');
		await expect(run({ action: 'list', category: 'nope' })).rejects.toThrow(/no list named "nope"/);

		// verbose: true restores the full backlog (with checkpoints); completion
		// log entries stay out of the list view to keep long sessions small.
		const full = await run({ action: 'list', verbose: true });
		expect(full.content[0]!.text).not.toContain('✓ 2026-08-10 Built the sign-in route. Verified: bun test.');

		// task narrows the list to one task's details, including its completion log.
		const one = await run({ action: 'list', task: '3' });
		expect(one.content[0]!.text).toContain('Task 3: Add sign-in. [x]');
		expect(one.content[0]!.text).toContain('✓ 2026-08-10 Built the sign-in route. Verified: bun test.');
		expect(one.content[0]!.text).not.toContain('Remove starter/demo surfaces.');
		await expect(run({ action: 'list', task: 'NOPE' })).rejects.toThrow(/no task NOPE \(tasks: 1, 2, 3\)/);

		const done = await run({ action: 'complete', task: '1', note: 'Verified with bun test.' });
		expect(done.content[0]!.text).toContain('Marked task 1 "Establish a clean local developer contract." done');
		expect(file().listTasks()[0]?.done).toBe(true);

		const checkpoint = await run({ action: 'checkpoint', task: '2', note: 'Removed routes; next step is the shell.' });
		expect(checkpoint.content[0]!.text).toContain('Checkpoint recorded for task 2');
		const afterCheckpoint = file();
		expect(afterCheckpoint.listTasks()[1]?.checkpoint).toBe('Removed routes; next step is the shell.');
		expect(afterCheckpoint.listTasks()[1]?.checkpointIteration).toBe(1);

		const logged = await run({ action: 'log', task: '1', date: '2026-08-11', note: 'Replaced the README. Verified: bun test.' });
		expect(logged.content[0]!.text).toContain('Completion log entry recorded');
		expect(file().listLogEntriesForTask(1).slice(1).map((e) => [e.date, e.note])).toEqual([['2026-08-11', 'Replaced the README. Verified: bun test.']]);

		// Creating a list is explicit; add to it after.
		await run({ action: 'new-list', name: 'auth' });
		const added = await run({ action: 'add', title: 'Add sign-out.', category: 'auth', body: '- Acceptance: sessions expire.' });
		expect(added.content[0]!.text).toContain('Added task 4 "Add sign-out." in category "auth"');
		expect(file().listTasks().find((t) => t.title === 'Add sign-out.')?.category).toBe('auth');

		// Unknown numbers report the known numbers.
		await expect(run({ action: 'complete', task: 'NOPE', note: 'Verified with bun test.' })).rejects.toThrow(/no task NOPE \(tasks: 1, 2, 3, 4\)/);

	// The file stays a valid ralph backlog after every mutation.
	expect(file().listTasks()).toHaveLength(4);
	});

	test('ralph_todo complete with kind "reopen" re-opens a completed task', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });
		await importTodo(fake, fakeCtx, 'import TODO.md');
		const ralph = fake.commands.get('ralph')!;
		await ralph.handler('start', fakeCtx.ctx);

		const tool = fake.tools.get('ralph_todo') as {
			execute: (
				id: string,
				params: Record<string, unknown>,
				signal: unknown,
				onUpdate: unknown,
				ctx: unknown
			) => Promise<{ content: Array<{ type: string; text: string }> }>;
		};
		const run = (params: Record<string, unknown>) => tool.execute('t', params, undefined, undefined, fakeCtx.ctx);
		const file = () => readBacklog();

		// Reopening requires the task to be done.
		await expect(run({ action: 'complete', task: '2', kind: 'reopen' })).rejects.toThrow(
			/task 2 is already open; nothing to reopen\./
		);
		await run({ action: 'complete', task: '1', note: 'Verified with bun test.' });
		expect(file().listTasks()[0]?.done).toBe(true);

		// ...and flips it back to open, clearing the completion timestamp and
		// recording the log entry with the reopen marker.
		const reopened = await run({
			action: 'complete',
			task: '1',
			kind: 'reopen',
			note: 'Test failed on Node 22; redoing.'
		});
		expect(reopened.content[0]!.text).toContain('Reopened task 1 "Establish a clean local developer contract."');
		expect(reopened.content[0]!.text).toContain('recorded the reopen log entry');
		const task = file().listTasks().find((t) => t.title === 'Establish a clean local developer contract.')!;
		expect(task.done).toBe(false);
		expect(task.completedAt).toBeNull();
		const entries = file().listLogEntriesForTask(task.id);
		expect(entries).toHaveLength(2);
		expect(entries[1]!.kind).toBe('reopen');
		expect(entries[1]!.note).toBe('Test failed on Node 22; redoing.');

		// Unknown numbers report the known numbers.
		await expect(run({ action: 'complete', task: 'NOPE', kind: 'reopen' })).rejects.toThrow(
			/no task NOPE \(tasks: 1, 2, 3\)/
		);
	});

	test('ralph_todo checkpoint over the cap is stored whole but the result asks for a condensed re-recording', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });
		await importTodo(fake, fakeCtx, 'import TODO.md');
		const ralph = fake.commands.get('ralph')!;
		await ralph.handler('start', fakeCtx.ctx);
		const tool = fake.tools.get('ralph_todo') as {
			execute: (
				id: string,
				params: Record<string, unknown>,
				signal: unknown,
				onUpdate: unknown,
				ctx: unknown
			) => Promise<{ content: Array<{ type: string; text: string }> }>;
		};
		const run = (params: Record<string, unknown>) => tool.execute('t', params, undefined, undefined, fakeCtx.ctx);
		const file = () => readBacklog();

		// Over the 600-char guideline: the stored note is not truncated, but the
		// tool result asks for a condensed re-recording.
		const long = 'w'.repeat(700);
		const over = await run({ action: 'checkpoint', task: '2', note: long });
		expect(over.content[0]!.text).toContain('Checkpoint recorded for task 2');
		expect(over.content[0]!.text).toContain('Your checkpoint is 700 chars (guideline: 600)');
		expect(over.content[0]!.text).toContain('re-record a condensed one');
		expect(file().listTasks()[1]?.checkpoint).toBe(long);

		// Under the cap: no feedback.
		const under = await run({ action: 'checkpoint', task: '2', note: 'Next: the shell.' });
		expect(under.content[0]!.text).toContain('Checkpoint recorded for task 2');
		expect(under.content[0]!.text).not.toContain('guideline');
	});

	test('ralph_todo complete with a note records the completion log entry in the same call', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });
		await importTodo(fake, fakeCtx, 'import TODO.md');
		const ralph = fake.commands.get('ralph')!;
		await ralph.handler('start', fakeCtx.ctx);

		const tool = fake.tools.get('ralph_todo') as {
			execute: (
				id: string,
				params: Record<string, unknown>,
				signal: unknown,
				onUpdate: unknown,
				ctx: unknown
			) => Promise<{ content: Array<{ type: string; text: string }> }>;
		};
		const run = (params: Record<string, unknown>) => tool.execute('t', params, undefined, undefined, fakeCtx.ctx);
		const file = () => readBacklog();

		// complete with a note: the note becomes the completion log entry, and the
		// result says so — the model never has to guess whether it was recorded.
		const done = await run({ action: 'complete', task: '1', note: 'Replaced the README. Verified: bun test.' });
		expect(done.content[0]!.text).toContain('Marked task 1 "Establish a clean local developer contract." done');
		expect(done.content[0]!.text).toContain('recorded the completion log entry');
		expect(file().listTasks()[0]?.done).toBe(true);
		expect(file().listLogEntriesForTask(1).map((e) => e.note)).toEqual(['Replaced the README. Verified: bun test.']);

		// The entry shows in the task detail view.
		const detail = await run({ action: 'list', task: '1' });
		expect(detail.content[0]!.text).toContain('Replaced the README. Verified: bun test.');

		await expect(run({ action: 'complete', task: '2' })).rejects.toThrow('completion note');
		expect(file().listTasks()[1]?.done).toBe(false);
	});

	test('ralph_todo manages the session ralph file from chat without an active loop', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });
		await importTodo(fake, fakeCtx, 'import TODO.md');

		const tool = fake.tools.get('ralph_todo') as {
			execute: (
				id: string,
				params: Record<string, unknown>,
				signal: unknown,
				onUpdate: unknown,
				ctx: unknown
			) => Promise<{ content: Array<{ type: string; text: string }> }>;
		};
		const run = (params: Record<string, unknown>) => tool.execute('t', params, undefined, undefined, fakeCtx.ctx);

		// list works without a loop.
		const list = await run({ action: 'list' });
		expect(list.content[0]!.text).toContain('Establish a clean local developer contract.');

		// next returns a compact view of only the first open task.
		const next = await run({ action: 'next' });
		expect(next.content[0]!.text).toContain('Next task: 1 Establish a clean local developer contract.');
		expect(next.content[0]!.text).toContain('Task body:');
		expect(next.content[0]!.text).not.toContain('Remove starter/demo surfaces.');
		expect(next.content[0]!.text).not.toContain('Completion log');

		// Creating a list is explicit: new-list first, then add to it.
		const created = await run({ action: 'new-list', name: 'Docs' });
		expect(created.content[0]!.text).toContain('Created list "Docs"');
		const added = await run({ action: 'add', title: 'Write the onboarding doc.', category: 'Docs' });
		expect(added.content[0]!.text).toContain('category "Docs"');
		const backlog = readBacklog();
		const task = backlog.listTasks().find((t) => t.title === 'Write the onboarding doc.');
		expect(task?.category).toBe('Docs');
		// Adding to a list that does not exist yet creates it (session backlog).
		const addedMissing = await run({ action: 'add', title: 'Nope.', category: 'Missing' });
		expect(addedMissing.content[0]!.text).toContain('category "Missing"');
		// Adding without a category defaults to the session category.
		const addedDefault = await run({ action: 'add', title: 'No list.' });
		expect(addedDefault.content[0]!.text).toContain('category "General"');

		// complete and log work without a loop too.
		const done = await run({ action: 'complete', task: '1' });
		expect(done.content[0]!.text).toContain('Marked task 1 "Establish a clean local developer contract." done');
		const logged = await run({ action: 'log', task: '1', note: 'Did it.' });
		expect(logged.content[0]!.text).toContain('Completion log entry recorded');

		// move reorders tasks in the file.
		const moved = await run({ action: 'move', task: '4', direction: 'up' });
		expect(moved.content[0]!.text).toContain('Moved task 3 "Write the onboarding doc." up by 1.');
		const afterMove = readBacklog();
		expect(afterMove.listTasks().map((t) => t.title)).toEqual([
			'Establish a clean local developer contract.',
			'Remove starter/demo surfaces.',
			'Write the onboarding doc.',
			'Add sign-in.',
			'Nope.',
			'No list.'
		]);
		// Moving it back down succeeds; one more step past the edge is refused.
		await run({ action: 'move', task: '3', direction: 'down' });
		await expect(run({ action: 'move', task: '6', direction: 'down' })).rejects.toThrow(/already last/);
		await expect(run({ action: 'move', task: '3' })).rejects.toThrow(/direction/);

		// update with category moves the task to another list.
		const recat = await run({ action: 'update', task: '5', category: 'Docs' });
		expect(recat.content[0]!.text).toContain('Updated task 5 "Nope." (moved to category "Docs")');
		const afterRecat = readBacklog();
		expect(afterRecat.listTasks().find((t) => t.title === 'Nope.')?.category).toBe('Docs');
		// Moving to a missing list auto-creates it (session backlog).
		const recatMissing = await run({ action: 'update', task: '6', category: 'Archive' });
		expect(recatMissing.content[0]!.text).toContain('(moved to category "Archive")');
		expect(readBacklog().listTasks().find((t) => t.title === 'No list.')?.category).toBe('Archive');
		// A title-only update still works; no changes at all is refused.
		await run({ action: 'update', task: '2', title: 'Remove starter/demo surfaces (again).' });
		await expect(run({ action: 'update', task: '2' })).rejects.toThrow(/title, body, and\/or category/);

		// delete removes the task and its completion log entries.
		await run({ action: 'log', task: '5', note: 'Before the delete.' });
		const deleted = await run({ action: 'delete', task: '5' });
		expect(deleted.content[0]!.text).toContain('Deleted task 5 "Nope."');
		const afterDelete = readBacklog();
		expect(afterDelete.listTasks().map((t) => t.title)).not.toContain('Nope.');
		expect(afterDelete.listLogEntries().some((entry) => entry.note === 'Before the delete.')).toBe(false);
		await expect(run({ action: 'delete', task: '99' })).rejects.toThrow(/no task 99/);
		await expect(run({ action: 'delete' })).rejects.toThrow(/requires the task number/);
		// category resolves the number in that list (like list/search): the
		// Archive task 1 is "No list.", not the global task 1.
		const scopedDelete = await run({ action: 'delete', task: '1', category: 'Archive' });
		expect(scopedDelete.content[0]!.text).toContain('Deleted task 1 "No list." in category "Archive"');
		const afterScopedDelete = readBacklog();
		expect(afterScopedDelete.listTasks().map((t) => t.title)).not.toContain('No list.');
		expect(afterScopedDelete.listTasks().map((t) => t.title)).toContain('Establish a clean local developer contract.');
		await expect(run({ action: 'delete', task: '1', category: 'No such list' })).rejects.toThrow(/no list named/);

		// checkpoint requires an active loop.
		await expect(run({ action: 'checkpoint', task: '2', note: 'x' })).rejects.toThrow(/active Ralph loop/);
	});

	test('ralph_todo add-many adds a batch of tasks all-or-nothing', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });
		await importTodo(fake, fakeCtx, 'import TODO.md');

		const tool = fake.tools.get('ralph_todo') as {
			execute: (
				id: string,
				params: Record<string, unknown>,
				signal: unknown,
				onUpdate: unknown,
				ctx: unknown
			) => Promise<{ content: Array<{ type: string; text: string }> }>;
		};
		const run = (params: Record<string, unknown>) => tool.execute('t', params, undefined, undefined, fakeCtx.ctx);

		// A batch in one list, with one entry overriding to another list.
		await run({ action: 'new-list', name: 'Docs' });
		await run({ action: 'new-list', name: 'Infra' });
		const batch = await run({
			action: 'add-many',
			category: 'Infra',
			tasks: [
				{ title: 'First batch task.' },
				{ title: 'Second batch task.', body: '- detail' },
				{ title: 'Doc task.', category: 'Docs' }
			]
		});
		expect(batch.content[0]!.text).toContain('Added 3 tasks:');
		expect(batch.content[0]!.text).toContain('[Infra]');
		expect(batch.content[0]!.text).toContain('[Docs]');
		const backlog = readBacklog();
		expect(backlog.listTasks().slice(-3).map((t) => t.title)).toEqual([
			'First batch task.',
			'Second batch task.',
			'Doc task.'
		]);
		expect(backlog.listTasks().at(-3)?.category).toBe('Infra');
		expect(backlog.listTasks().at(-2)?.category).toBe('Infra');
		expect(backlog.listTasks().at(-1)?.category).toBe('Docs');
		expect(backlog.listTasks().at(-2)?.body).toBe('- detail');

		// A missing category is refused: nothing is added.
		const before = backlog.listTasks().length;
		await expect(run({ action: 'add-many', tasks: [{ title: 'X.' }] })).rejects.toThrow(/requires a category/);
		expect(readBacklog().listTasks().length).toBe(before);

		// An unknown batch category is created (session backlog): the whole batch lands.
		const addedNope = await run({ action: 'add-many', category: 'Nope', tasks: [{ title: 'X.' }, { title: 'Y.', category: 'Docs' }] });
		expect(addedNope.content[0]!.text).toContain('Added 2 tasks:');
		expect(readBacklog().categories()).toContain('Nope');

		// An unknown per-entry override is created as well.
		const addedOverride = await run({ action: 'add-many', category: 'Infra', tasks: [{ title: 'X.' }, { title: 'Y.', category: 'Nope' }] });
		expect(addedOverride.content[0]!.text).toContain('Added 2 tasks:');

		// An empty batch is refused.
		await expect(run({ action: 'add-many', tasks: [] })).rejects.toThrow(/non-empty/);
	});

	test('ralph_todo search finds tasks by keyword without writing the file', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });
		await importTodo(fake, fakeCtx, 'import TODO.md');
		const ralph = fake.commands.get('ralph')!;
		await ralph.handler('start', fakeCtx.ctx);

		const tool = fake.tools.get('ralph_todo') as {
			execute: (
				id: string,
				params: Record<string, unknown>,
				signal: unknown,
				onUpdate: unknown,
				ctx: unknown
			) => Promise<{ content: Array<{ type: string; text: string }> }>;
		};
		const run = (params: Record<string, unknown>) => tool.execute('t', params, undefined, undefined, fakeCtx.ctx);
		const before = renderFile();

		// query is required.
		await expect(run({ action: 'search' })).rejects.toThrow(/search requires the query/);

		// Matches the title and the completion log note of the same task.
		const found = await run({ action: 'search', query: 'sign-in' });
		expect(found.content[0]!.text).toContain('Search "sign-in": 1 of 3 tasks match in all lists.');
		expect(found.content[0]!.text).toContain('- [x] 3 Add sign-in. [General]');
		expect(found.content[0]!.text).toContain('~ log ✓ 2026-08-10 Built the sign-in route. Verified: bun test.');
		// Non-matching tasks stay out of the result.
		expect(found.content[0]!.text).not.toContain('Remove starter/demo surfaces.');

		// Case-insensitive; unknown categories are rejected.
		const ci = await run({ action: 'search', query: 'SIGN-IN' });
		expect(ci.content[0]!.text).toContain('3 Add sign-in.');
		await expect(run({ action: 'search', query: 'sign-in', category: 'nope' })).rejects.toThrow(/no list named "nope"/);

		// No matches reports the searched scope.
		const none = await run({ action: 'search', query: 'werkvoorraad' });
		expect(none.content[0]!.text).toBe('No matches for "werkvoorraad" (3 tasks in all lists).');

		// Search is read-only: the backlog file is untouched.
		expect(renderFile()).toBe(before);
	});


	test('ralph_todo import converts a Markdown backlog into the session ralph file', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });

		const tool = fake.tools.get('ralph_todo') as {
			execute: (
				id: string,
				params: Record<string, unknown>,
				signal: unknown,
				onUpdate: unknown,
				ctx: unknown
			) => Promise<{ content: Array<{ type: string; text: string }> }>;
		};
		const run = (params: Record<string, unknown>) => tool.execute('t', params, undefined, undefined, fakeCtx.ctx);

		// Import without a loop creates the session ralph file from the Markdown file.
		// Without a category, tasks are stamped with the file-name-derived
		// default (TODO.md → General) so they show up in the todos view.
		const imported = await run({ action: 'import', file: 'TODO.md' });
		expect(imported.content[0]!.text).toContain('Imported 3 tasks (2 open)');
		expect(imported.content[0]!.text).toContain('category "General"');
		let file = readBacklog();
		expect(file.sources()).toEqual(['TODO.md']);
		expect(file.listTasks()[0]?.title).toBe('Establish a clean local developer contract.');
		expect(file.listTasks()[0]?.category).toBe('General');

		// Re-importing the same source is refused (the source is recorded).
		await expect(run({ action: 'import', file: 'TODO.md' })).rejects.toThrow(/already imported into/);

		// A second Markdown file merges into the same backlog.
		await writeFile(
			join(dir, 'EMAIL.md'),
			['# Email backlog', '', '- [ ] Draft the reply template.', '- [x] Archive the inbox.'].join('\n')
		);
		// Omitted category defaults to the file-name-derived name (EMAIL.md → Email).
		const merged = await run({ action: 'import', file: 'EMAIL.md' });
		expect(merged.content[0]!.text).toContain('Merged 2 tasks');
		file = readBacklog();
		expect(file.sources()).toEqual(['TODO.md', 'EMAIL.md']);
		expect(file.listTasks().find((t) => t.title === 'Draft the reply template.')?.category).toBe('Email');

		// Non-Markdown input, missing files, and a missing path are refused.
		await expect(run({ action: 'import', file: 'TODO.ralph' })).rejects.toThrow(/only accepts Markdown TODO files/);
		await expect(run({ action: 'import', file: 'NOPE.md' })).rejects.toThrow(/Could not read NOPE\.md/);
		await expect(run({ action: 'import' })).rejects.toThrow(/requires the file path/);
	});
	test('completing a task through ralph_todo queues the completed-task cycle', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });
		await importTodo(fake, fakeCtx, 'import TODO.md');
		const ralph = fake.commands.get('ralph')!;
		await ralph.handler('start', fakeCtx.ctx);

		const tool = fake.tools.get('ralph_todo') as {
			execute: (
				id: string,
				params: Record<string, unknown>,
				signal: unknown,
				onUpdate: unknown,
				ctx: unknown
			) => Promise<unknown>;
		};
		await tool.execute('t', { action: 'complete', task: '1', note: 'Verified with bun test.' }, undefined, undefined, fakeCtx.ctx);

		fake.userMessages.length = 0;
		await fake.fire('agent_settled', fakeCtx.ctx, {});
		await flush();

		// The recording prompt is the ralph variant (log via the tool, not file edits).
		expect(fake.userMessages.length).toBe(1);
		expect(fake.userMessages[0].text).toContain('action "log"');
		expect(statusLine(fakeCtx.widgets)).toContain('recording');
	});

	test('ralph_todo without a loop needs a backlog; init bootstraps it; a Markdown TODO is refused at start', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });

		const tool = fake.tools.get('ralph_todo') as {
			execute: (
				id: string,
				params: Record<string, unknown>,
				signal: unknown,
				onUpdate: unknown,
				ctx: unknown
			) => Promise<{ content: Array<{ type: string; text: string }> }>;
		};
		const run = (params: Record<string, unknown>) => tool.execute('t', params, undefined, undefined, fakeCtx.ctx);

		// No loop and no TODO.ralph: actions point at init (or import).
		await expect(run({ action: 'list' })).rejects.toThrow(
			/No Ralph backlog at .*Bootstrap it with ralph_todo action "init"/s
		);
		await expect(run({ action: 'add', title: 'Nope.' })).rejects.toThrow(/Bootstrap it with ralph_todo action "init"/);
		await expect(readFile(autoFile(), 'utf8')).rejects.toThrow();

		// init creates the file; new-list and add then work on it.
		const created = await run({ action: 'init' });
		expect(created.content[0]!.text).toContain('Created empty Ralph backlog');
		const listCreated = await run({ action: 'new-list', name: 'Docs' });
		expect(listCreated.content[0]!.text).toContain('Created list "Docs"');
		const added = await run({ action: 'add', title: 'Write the onboarding doc.', category: 'Docs' });
		expect(added.content[0]!.text).toContain('category "Docs"');
		const backlog = readBacklog();
		const task = backlog.listTasks().find((t) => t.title === 'Write the onboarding doc.');
		expect(task?.category).toBe('Docs');

		// A non-ralph session file is refused at start: import or replace it first.
		const ralph = fake.commands.get('ralph')!;
		await writeFile(autoFile(), '- [ ] a markdown task\n');
		await ralph.handler('start', fakeCtx.ctx);
		expect(fakeCtx.notifications.at(-1)?.message).toContain('Ralph loops run on ralph-format backlogs only');
	});

	test('ralph_todo init bootstraps a missing backlog and is idempotent', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });

		const tool = fake.tools.get('ralph_todo') as {
			execute: (
				id: string,
				params: Record<string, unknown>,
				signal: unknown,
				onUpdate: unknown,
				ctx: unknown
			) => Promise<{ content: Array<{ type: string; text: string }> }>;
		};
		const run = (params: Record<string, unknown>) => tool.execute('t', params, undefined, undefined, fakeCtx.ctx);

		// init creates the missing file.
		const created = await run({ action: 'init' });
		expect(created.content[0]!.text).toContain('Created empty Ralph backlog');
		expect(readBacklog().listTasks()).toHaveLength(0);

		// init is idempotent on an existing ralph backlog.
		const again = await run({ action: 'init' });
		expect(again.content[0]!.text).toContain('already exists');

		// init refuses to overwrite a non-ralph file.
		await writeFile(autoFile(), '# not a backlog\n');
		await expect(run({ action: 'init' })).rejects.toThrow(/refusing to overwrite/);
	});
});

describe('ralph-loop extension (goal mode start)', () => {
	const GOAL_OPEN = `# ralph v2

G "Rewrite the app" open
GB
  - Port the routes.

T 1 - "Port the routes."
`;

	const GOAL_DONE = `# ralph v2

G "Rewrite the app" done
GE "All routes render."

T 1 - "Port the routes."
D 1
`;

	const GOAL_NO_TASKS = `# ralph v2

G "Rewrite the app" open
GB
  - Port the routes.
`;

	const RALPH_FINISHED = `# ralph v2

T 1 - "Task one"
D 1

T 2 - "Task two"
D 2
`;

	const stateEntries = (fake: ReturnType<typeof createFakePi>) =>
		fake.entries.filter((entry) => entry.customType === 'ralph-loop-state');

	test('start --goal is refused when the backlog has no goal', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await writeFile(autoFile(), RALPH_V1);
		await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });
		const ralph = fake.commands.get('ralph')!;
		await ralph.handler('start --goal', fakeCtx.ctx);
		expect(fake.userMessages.length).toBe(0);
		expect(fakeCtx.notifications.at(-1)?.message).toContain('has no goal');
	});

	test('start --goal is refused when the goal is already complete', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await writeFile(autoFile(), GOAL_DONE);
		await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });
		const ralph = fake.commands.get('ralph')!;
		await ralph.handler('start --goal', fakeCtx.ctx);
		expect(fake.userMessages.length).toBe(0);
		expect(fakeCtx.notifications.at(-1)?.message).toContain('goal is already complete');
	});

	test('start --goal starts with an open goal and zero open tasks', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await writeFile(autoFile(), GOAL_NO_TASKS);
		await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });
		const ralph = fake.commands.get('ralph')!;
		await ralph.handler('start --goal', fakeCtx.ctx);
		expect(fake.userMessages.length).toBe(1);
		expect(statusLine(fakeCtx.widgets)).toContain('task: 0/0 (iteration 1)');
		expect(stateEntries(fake).at(-1)!.data.mode).toBe('goal');
	});

	test('start --goal starts with an open goal and open tasks', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await writeFile(autoFile(), GOAL_OPEN);
		await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });
		const ralph = fake.commands.get('ralph')!;
		await ralph.handler('start --goal', fakeCtx.ctx);
		expect(fake.userMessages.length).toBe(1);
		expect(statusLine(fakeCtx.widgets)).toContain('task: 1/1 (iteration 1)');
		expect(stateEntries(fake).at(-1)!.data.mode).toBe('goal');
	});

	test('start without --goal is unchanged: finished backlog refused, goal ignored', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await writeFile(autoFile(), RALPH_FINISHED);
		await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });
		const ralph = fake.commands.get('ralph')!;

		await ralph.handler('start', fakeCtx.ctx);
		expect(fake.userMessages.length).toBe(0);
		expect(fakeCtx.notifications.at(-1)?.message).toContain('all TODO items are complete');

		// A goal in the backlog does not change task-mode validation.
		await writeFile(autoFile(), GOAL_OPEN);
		fakeCtx.notifications.length = 0;
		await ralph.handler('start', fakeCtx.ctx);
		expect(fake.userMessages.length).toBe(1);
		expect(statusLine(fakeCtx.widgets)).toContain('task: 1/1 (iteration 1)');
		expect(stateEntries(fake).at(-1)!.data.mode).toBe('tasks');
	});

	test('goal mode round-trips through persisted state and survives an exhausted plan', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await writeFile(autoFile(), GOAL_NO_TASKS);
		await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });
		const ralph = fake.commands.get('ralph')!;
		await ralph.handler('start --goal', fakeCtx.ctx);
		expect(fake.userMessages.length).toBe(1);

		const entry = stateEntries(fake).at(-1)!;
		expect(entry.data.mode).toBe('goal');

		// Reload the session: the goal loop stays active with zero open tasks
		// (the planning state) instead of stopping as a finished task loop.
		const reloaded = createFakePi();
		extension(reloaded.pi as never);
		const reloadedCtx = createFakeCtx(dir);
		reloadedCtx.ctx.sessionManager.getBranch = () => [entry];
		await reloaded.fire('session_start', reloadedCtx.ctx, { reason: 'startup' });
		await reloaded.commands.get('ralph')!.handler('status', reloadedCtx.ctx);
		expect(reloadedCtx.notifications.at(-1)?.message).toContain('Ralph goal loop is active');
	});

	test('persisted state without a mode normalizes to the task loop', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await writeFile(autoFile(), GOAL_NO_TASKS);
		await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });
		const ralph = fake.commands.get('ralph')!;
		await ralph.handler('start --goal', fakeCtx.ctx);
		expect(fake.userMessages.length).toBe(1);

		// A session persisted before the mode existed: strip it and reload.
		// The exhausted plan now stops the loop, exactly as task mode always did.
		const legacy = { ...stateEntries(fake).at(-1)!, data: { ...stateEntries(fake).at(-1)!.data, mode: undefined } };
		const reloaded = createFakePi();
		extension(reloaded.pi as never);
		const reloadedCtx = createFakeCtx(dir);
		reloadedCtx.ctx.sessionManager.getBranch = () => [legacy];
		await reloaded.fire('session_start', reloadedCtx.ctx, { reason: 'startup' });
		await reloaded.commands.get('ralph')!.handler('status', reloadedCtx.ctx);
		expect(reloadedCtx.notifications.at(-1)?.message).toBe('Ralph loop is stopped');
	});
});

describe('ralph-loop extension (status mode and goal state)', () => {
	type GoalTool = {
		execute: (
			id: string,
			params: Record<string, unknown>,
			signal: unknown,
			onUpdate: unknown,
			ctx: unknown
		) => Promise<{ content: Array<{ type: string; text: string }>; terminate?: boolean }>;
	};

	const GOAL_OPEN = `# ralph v2

G "Rewrite the app" open
GB
  - Port the routes.

T 1 - "Port the routes."
`;

	const GOAL_READY_FOR_REVIEW = GOAL_OPEN + 'D 1\n';

	const goalTool = (fake: ReturnType<typeof createFakePi>): GoalTool => {
		const tool = fake.tools.get('ralph_goal') as GoalTool | undefined;
		expect(tool).toBeDefined();
		return tool!;
	};

	test('task-mode status is unchanged: no mode marker, no goal segment', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await writeFile(autoFile(), RALPH_V1);
		await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });
		await fake.commands.get('ralph')!.handler('start', fakeCtx.ctx);

		const status = statusLine(fakeCtx.widgets);
		expect(status).toContain('Ralph: on');
		expect(status).not.toContain('Ralph (goal)');
		expect(status).not.toContain('goal:');
		expect(status).toContain('iteration 1/10');
		expect(status).toContain('task: 1/3 (iteration 1)');

		await fake.commands.get('ralph')!.handler('status', fakeCtx.ctx);
		const message = fakeCtx.notifications.at(-1)?.message ?? '';
		expect(message).toContain('Ralph loop is active · iteration 1/10 · task: 1/3 (iteration 1)');
		expect(message).toMatch(ROLLOVER_PROGRESS_PATTERN);
	});

	test('task-mode status ignores a goal present in the backlog', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await writeFile(autoFile(), GOAL_OPEN);
		await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });
		await fake.commands.get('ralph')!.handler('start', fakeCtx.ctx);

		const status = statusLine(fakeCtx.widgets);
		expect(status).toContain('Ralph: on');
		expect(status).not.toContain('Ralph (goal)');
		expect(status).not.toContain('goal:');

		await fake.commands.get('ralph')!.handler('status', fakeCtx.ctx);
		const message = fakeCtx.notifications.at(-1)?.message ?? '';
		expect(message).toContain('Ralph loop is active · iteration 1/10 · task: 1/1 (iteration 1)');
		expect(message).toMatch(ROLLOVER_PROGRESS_PATTERN);
	});

	test('goal-mode status shows the mode marker and an open goal', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await writeFile(autoFile(), GOAL_OPEN);
		await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });
		await fake.commands.get('ralph')!.handler('start --goal', fakeCtx.ctx);

		const status = statusLine(fakeCtx.widgets);
		expect(status).toContain('Ralph (goal): on');
		expect(status).toContain('iteration 1/10');
		expect(status).toContain('task: 1/1 (iteration 1)');
		expect(status).toContain('goal: open');

		await fake.commands.get('ralph')!.handler('status', fakeCtx.ctx);
		const message = fakeCtx.notifications.at(-1)?.message ?? '';
		expect(message).toContain('Ralph goal loop is active · iteration 1/10 · task: 1/1 (iteration 1) · goal: open');
		expect(message).toMatch(ROLLOVER_PROGRESS_PATTERN);
	});

	test('goal status follows claim and user approval', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await writeFile(autoFile(), GOAL_READY_FOR_REVIEW);
		await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });
		await fake.commands.get('ralph')!.handler('start --goal', fakeCtx.ctx);
		const run = (params: Record<string, unknown>) =>
			goalTool(fake).execute('t', params, undefined, undefined, fakeCtx.ctx);

		expect(statusLine(fakeCtx.widgets)).toContain('Ralph (goal): reviewing goal');
		// Claim: the loop blocks on the approval gate and the status shows claimed.
		const result = await run({ action: 'complete', note: 'All criteria verified: bun test green.' });
		expect(result.terminate).toBe(true);
		expect(statusLine(fakeCtx.widgets)).toContain('Ralph (goal): waiting');
		expect(statusLine(fakeCtx.widgets)).toContain('goal: claimed');
		await fake.commands.get('ralph')!.handler('status', fakeCtx.ctx);
		expect(fakeCtx.notifications.at(-1)?.message).toContain('Ralph goal loop is awaiting your decision');

		await fake.commands.get('ralph')!.handler('approve', fakeCtx.ctx);
		expect(statusLine(fakeCtx.widgets)).toContain('Ralph (goal): off');
		expect(fakeCtx.notifications.at(-1)?.message).toContain('approved by you');
		expect(readBacklog().goal()?.status).toBe('done');
	});

	test('goal status returns to open after a rejected completion', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await writeFile(autoFile(), GOAL_READY_FOR_REVIEW);
		await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });
		await fake.commands.get('ralph')!.handler('start --goal', fakeCtx.ctx);
		const run = (params: Record<string, unknown>) =>
			goalTool(fake).execute('t', params, undefined, undefined, fakeCtx.ctx);

		// Claim, then the user rejects: withdraw returns the goal to open.
		await run({ action: 'complete', note: 'All criteria verified: bun test green.' });
		const reply = await fake.fire('input', fakeCtx.ctx, { source: 'interactive', text: 'The new framework migration is missing.' });
		expect(reply).toMatchObject({ action: 'transform', text: expect.stringContaining('action "withdraw"') });
		await run({ action: 'withdraw', note: 'The new framework migration is missing.' });

		expect(statusLine(fakeCtx.widgets)).toContain('Ralph (goal): reviewing goal');
		expect(statusLine(fakeCtx.widgets)).toContain('goal: open');
		await fake.commands.get('ralph')!.handler('status', fakeCtx.ctx);
		const message = fakeCtx.notifications.at(-1)?.message ?? '';
		expect(message).toContain('Ralph goal loop is active · reviewing goal · iteration 1/10 · task: 1/1 (done) (iteration 1) · goal: open');
		expect(message).toMatch(ROLLOVER_PROGRESS_PATTERN);
	});

	test('status shows the progress on each rollover limit', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await writeFile(autoFile(), RALPH_V1);
		// A measurable session: five branch messages and a 2MB session file.
		for (let i = 0; i < 5; i += 1) {
			fakeCtx.branchEntries.push({ type: 'message', id: `m-${i}`, message: { role: 'user', content: 'x' } });
		}
		await writeFile(join(dir, 'session.jsonl'), Buffer.alloc(2 * 1048576));
		await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });
		await fake.commands.get('ralph')!.handler('start', fakeCtx.ctx);

		await fake.commands.get('ralph')!.handler('status', fakeCtx.ctx);
		const message = fakeCtx.notifications.at(-1)?.message ?? '';
		expect(message).toContain('Ralph loop is active');
		expect(message).toMatch(/ · session: file 2\.0MB\/50MB · messages 5\/3000 \(auto rollover disabled\)$/);
	});

	test('status shows the limits without the disabled note when auto rollover is on', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await writeFile(
			join(dir, '.pi', 'ralph-loop.json'),
			`${JSON.stringify({
				contextThresholds: {},
				dndMode: false,
				maxIterations: 10,
				rollover: { enabled: true, maxMB: 50, maxMessages: 3000 }
			})}\n`
		);
		await writeFile(autoFile(), RALPH_V1);
		await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });
		await fake.commands.get('ralph')!.handler('start', fakeCtx.ctx);

		await fake.commands.get('ralph')!.handler('status', fakeCtx.ctx);
		const message = fakeCtx.notifications.at(-1)?.message ?? '';
		expect(message).toContain('Ralph loop is active');
		expect(message).toMatch(/ · session: file \d+\.\dMB\/50MB · messages \d+\/3000$/);
	});
});

type DecisionTool = {
	description: string;
	execute: (
		id: string, params: Record<string, unknown>, signal: unknown, onUpdate: unknown, ctx: unknown
	) => Promise<{ content: Array<{ type: string; text: string }>; terminate?: boolean }>;
};

describe('ralph-loop extension (operator commands)', () => {
	const CLAIMED = '# ralph v2\n\nG "Example goal" claimed\nGB\n  Ship the patch.\nGE "All checks passed."\n';

	async function setup() {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });
		return { fake, fakeCtx, run: (args: string) => fake.commands.get('ralph')!.handler(args, fakeCtx.ctx) };
	}

	test('dnd changes only the session, persists through reload, and updates model guidance', async () => {
		const { fake, fakeCtx, run } = await setup();
		const dirConfig = join(dir, '.pi', 'ralph-loop.json');
		const oldConfig = await readFile(dirConfig, 'utf8');
		await run('dnd');
		expect(statusLine(fakeCtx.widgets)).toContain('dnd');
		expect(fake.userMessages).toHaveLength(0);
		expect(await readFile(dirConfig, 'utf8')).toBe(oldConfig);
		expect(existsSync(join(agentDir, 'ralph', 'config.json'))).toBe(false);

		await writeFile(autoFile(), RALPH_V1);
		fakeCtx.branchEntries.push(...fake.entries);
		await fake.fire('session_start', fakeCtx.ctx, { reason: 'reload' });
		await run('start');
		expect(fake.userMessages.at(-1)?.text).toContain('Do Not Disturb is on');
		await run('dnd invalid');
		expect(fakeCtx.notifications.at(-1)?.message).toContain('Usage: /ralph dnd');
		expect(statusLine(fakeCtx.widgets)).toContain('dnd');
		await run('dnd off');
		const prompt = await fake.fire('before_agent_start', fakeCtx.ctx, { systemPrompt: 'Base' });
		expect(prompt).toMatchObject({ systemPrompt: expect.stringContaining('The user set Do Not Disturb off for this session') });
		expect(statusLine(fakeCtx.widgets)).not.toContain('dnd');
		expect(fake.userMessages).toHaveLength(1);
	});

	test('auto toggles for this session, survives reload, and selects the auto loop on start', async () => {
		const { fake, fakeCtx, run } = await setup();
		expect(fake.activeTools).not.toContain('ralph_todo');

		await run('auto');
		expect(fakeCtx.notifications.at(-1)?.message).toBe('Ralph auto mode on for this session.');
		expect(statusLine(fakeCtx.widgets)).toContain('Ralph: auto');
		expect(fake.activeTools).toContain('ralph_todo');
		expect(fake.activeTools).toContain('ralph_cycle');
		expect(fake.activeTools).toContain('ralph_goal');
		expect(fake.userMessages).toHaveLength(0);
		await run('status');
		expect(fakeCtx.notifications.at(-1)?.message).toContain('auto mode: on');

		for (const invalid of ['auto invalid', 'auto off extra']) {
			await run(invalid);
			expect(fakeCtx.notifications.at(-1)?.message).toBe('Usage: /ralph auto [on | off]');
		}
		expect(statusLine(fakeCtx.widgets)).toContain('Ralph: auto');
		expect(fake.entries.some(({ customType }) => customType === 'ralph-loop-config')).toBe(false);
		expect(existsSync(join(agentDir, 'ralph', 'config.json'))).toBe(false);

		fakeCtx.branchEntries.push(...fake.entries);
		await fake.fire('session_start', fakeCtx.ctx, { reason: 'reload' });
		expect(statusLine(fakeCtx.widgets)).toContain('Ralph: auto');
		await run('start');
		expect(fake.userMessages.at(-1)?.text).toContain('Run the Ralph auto loop');

		await run('auto off');
		expect(statusLine(fakeCtx.widgets)).toContain('Ralph (auto):');
		expect(fake.userMessages).toHaveLength(1);
		await run('stop');
		expect(statusLine(fakeCtx.widgets)).toContain('Ralph: off');
	});

	test('auto off overrides configured auto mode without removing tools mid-session or affecting another session', async () => {
		const dirConfig = join(dir, '.pi', 'ralph-loop.json');
		const oldConfig = JSON.stringify({ contextThresholds: {}, autoMode: 'on' });
		await writeFile(dirConfig, oldConfig);
		const { fake, fakeCtx, run } = await setup();
		expect(statusLine(fakeCtx.widgets)).toContain('Ralph: auto');
		const before = [...fake.activeTools];

		await run('auto');
		expect(statusLine(fakeCtx.widgets)).toContain('Ralph: off');
		expect(fake.activeTools).toEqual(before);
		expect(await readFile(dirConfig, 'utf8')).toBe(oldConfig);

		fakeCtx.branchEntries.push(...fake.entries);
		fakeCtx.usagePercent.value = 90;
		await fake.fire('session_start', fakeCtx.ctx, { reason: 'reload' });
		await fake.fire('agent_settled', fakeCtx.ctx);
		expect(fake.userMessages).toHaveLength(0);
		expect(fake.activeTools).not.toContain('ralph_todo');

		fakeCtx.usagePercent.value = 5;
		await writeFile(autoFile(), RALPH_V1);
		await run('start');
		expect(fake.userMessages.at(-1)?.text).toContain('Run the Ralph loop');

		const otherCtx = createFakeCtx(dir);
		await fake.fire('session_start', otherCtx.ctx, { reason: 'new' });
		expect(statusLine(otherCtx.widgets)).toContain('Ralph: auto');
	});

	test('auto on can re-enable the intercept after stop; force stop then disables only the session override', async () => {
		const { fake, fakeCtx, run } = await setup();
		await run('auto on');
		await run('start');
		await run('stop');

		fakeCtx.usagePercent.value = 90;
		await fake.fire('agent_settled', fakeCtx.ctx);
		expect(fake.userMessages).toHaveLength(1);
		await run('auto on');
		expect(fake.userMessages).toHaveLength(1);
		await fake.fire('agent_settled', fakeCtx.ctx);
		expect(statusLine(fakeCtx.widgets)).toContain('Ralph (auto): finishing');

		await run('stop --force');
		expect(statusLine(fakeCtx.widgets)).toContain('Ralph: off');
		expect(fake.entries.at(-2)).toMatchObject({ customType: 'ralph-auto-override', data: 'off' });
		expect(fake.entries.some(({ customType }) => customType === 'ralph-loop-config')).toBe(false);
	});

	test('pause lets the active turn finish without cycling; resume keeps the iteration and preserves the note', async () => {
		const { fake, fakeCtx, run } = await setup();
		await writeFile(autoFile(), RALPH_V1);
		await run('start');
		fakeCtx.idle.value = false;
		await fake.fire('agent_start', fakeCtx.ctx);
		await run('pause');
		expect(fakeCtx.notifications.at(-1)?.message).toContain('after the current turn');
		await run('resume');
		expect(fakeCtx.notifications.at(-1)?.message).toContain('Wait for the current turn');
		// Below the context threshold: an over-budget paused settle now queues
		// the finish-up instead (covered by the "paused settle over budget"
		// test), which would turn the resume into the recording turn.
		fakeCtx.usagePercent.value = 30;
		await fake.fire('message_update', fakeCtx.ctx);
		await fake.fire('message_end', fakeCtx.ctx, { message: { role: 'assistant', stopReason: 'stop' } });
		fakeCtx.idle.value = true;
		await fake.fire('agent_settled', fakeCtx.ctx);
		expect(fake.userMessages).toHaveLength(1);
		expect(fakeCtx.abortCalls.value).toBe(0);
		expect(statusLine(fakeCtx.widgets)).toContain('Ralph: paused');
		await run('resume Keep "the old API".');
		expect(fake.userMessages.at(-1)?.text).toContain('Keep "the old API".');
		expect(statusLine(fakeCtx.widgets)).toContain('iteration 1/10');
		expect(statusLine(fakeCtx.widgets)).toContain('Ralph: on');
	});

	test('a paused recording cycle stays paused on reload and resumes recording with the note', async () => {
		const { fake, fakeCtx, run } = await setup();
		await writeFile(autoFile(), RALPH_V1);
		await run('start');
		const cycle = fake.tools.get('ralph_cycle') as GoalTool;
		await cycle.execute('t', { note: 'Need fresh context' }, undefined, undefined, fakeCtx.ctx);
		await run('pause');
		const before = fake.userMessages.length;
		fakeCtx.branchEntries.push(...fake.entries);
		await fake.fire('session_start', fakeCtx.ctx, { reason: 'reload' });
		expect(fake.userMessages).toHaveLength(before);
		await run('resume Keep the existing implementation.');
		expect(fake.userMessages.at(-1)?.text).toContain('Finish up now');
		expect(fake.userMessages.at(-1)?.text).toContain('Keep the existing implementation.');
	});

	test('Do Not Disturb preserves a pending decision and lets the user resolve it', async () => {
		const { fake, fakeCtx, run } = await setup();
		await writeFile(autoFile(), RALPH_V1);
		await run('start');
		const ask = fake.tools.get('ralph_request_decision') as DecisionTool;
		await ask.execute('t', { question: 'May the API change?', context: 'Clients still rely on it.' }, undefined, undefined, fakeCtx.ctx);
		await run('dnd on');
		const followUp = await ask.execute('t', { question: 'What about a new API?' }, undefined, undefined, fakeCtx.ctx);
		expect(followUp).toMatchObject({ details: { rejected: true } });
		expect(followUp.terminate).toBeUndefined();
		await run('resume ignore this');
		expect(fakeCtx.notifications.at(-1)?.message).toContain('does not clear it');
		await run('review');
		const review = fakeCtx.notifications.at(-1)?.message;
		expect(review).toContain('May the API change?');
		expect(review).toContain('Clients still rely on it.');
		expect(review).not.toContain('What about a new API?');
		expect(statusLine(fakeCtx.widgets)).toContain('waiting (dnd');
		expect(fake.userMessages).toHaveLength(1);

		const reply = await fake.fire('input', fakeCtx.ctx, { source: 'interactive', text: 'Keep the API.' });
		expect(reply).toMatchObject({ action: 'transform', text: expect.stringContaining('leave the original decision pending') });
		const resolve = fake.tools.get('ralph_resolve_decision') as DecisionTool;
		await resolve.execute('t', { resolution: 'Keep the API.' }, undefined, undefined, fakeCtx.ctx);
		expect(fakeCtx.widgets.get('ralph-decision')).toBeUndefined();
	});

	test('review and reject a claimed goal without model interpretation', async () => {
		const { fake, fakeCtx, run } = await setup();
		await writeFile(autoFile(), CLAIMED);
		await run('start --goal');
		await run('review');
		const review = fakeCtx.notifications.at(-1)?.message;
		expect(review).toContain('All checks passed.');
		expect(review).toContain('/ralph approve or /ralph reject');
		await run('resume');
		await run('reject');
		expect(fake.userMessages).toHaveLength(0);
		expect(readBacklog().goal()?.status).toBe('claimed');
		await run('reject Windows coverage is missing.');
		const goal = readBacklog().goal();
		expect(goal).toMatchObject({ status: 'open', evidence: null, checkpoint: 'Windows coverage is missing.' });
		expect(statusLine(fakeCtx.widgets)).toContain('Ralph (goal): on');
		expect(fake.userMessages).toHaveLength(1);
		expect(fake.userMessages.at(-1)?.text).toContain('Windows coverage is missing.');
		await run('review');
		expect(fakeCtx.notifications.at(-1)?.message).toBe('Nothing is waiting for your review.');
	});

	test('reject restarts a stopped goal loop with the feedback in its checkpoint', async () => {
		const { fake, run } = await setup();
		await writeFile(autoFile(), CLAIMED);
		await run('reject Add a Linux check.');
		expect(readBacklog().goal()).toMatchObject({ status: 'open', checkpoint: 'Add a Linux check.' });
		expect(fake.userMessages).toHaveLength(1);
		expect(fake.userMessages[0]?.text).toContain('Add a Linux check.');
	});

	test('next and review do not create or migrate a backlog or trigger a turn', async () => {
		const { fake, fakeCtx, run } = await setup();
		await run('next');
		await run('review');
		expect(existsSync(autoFile())).toBe(false);
		const source = '# ralph v2\n\nT 1 - "Findings: Context only"\n\nT 2 - "First task"\nC 2 1\n  Add a regression.\n';
		await writeFile(autoFile(), source);
		await run('next');
		const preview = fakeCtx.notifications.at(-1)?.message;
		expect(preview).toContain('Next task: 2 First task');
		expect(preview).toContain('Add a regression.');
		expect(await readFile(autoFile(), 'utf8')).toBe(source);
		expect(fake.userMessages).toHaveLength(0);
	});
});

describe('ralph-loop extension (Do Not Disturb)', () => {
	async function start(dndMode: boolean) {
		await writeFile(join(dir, '.pi', 'ralph-loop.json'), JSON.stringify({ contextThresholds: {}, dndMode }));
		await writeFile(autoFile(), RALPH_V1);
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });
		await fake.commands.get('ralph')!.handler('start', fakeCtx.ctx);
		await fake.fire('agent_start', fakeCtx.ctx);
		const tool = fake.tools.get('ralph_request_decision') as DecisionTool;
		return {
			fake, fakeCtx, tool,
			ask: (context?: string) => tool.execute('t', { question: 'May the API change?', context }, undefined, undefined, fakeCtx.ctx)
		};
	}

	test('updates decision guidance without changing the tool definition or activation', async () => {
		const normal = await start(false);
		expect(normal.fake.userMessages.at(-1)?.text).not.toContain('Do Not Disturb is on');
		expect((await normal.ask()).terminate).toBe(true);
		const dnd = await start(true);
		expect(dnd.fake.userMessages.at(-1)?.text).toContain('Figure it out yourself and keep working on the current task');
		const prompt = await dnd.fake.fire('before_agent_start', dnd.fakeCtx.ctx, { systemPrompt: 'Base' });
		expect(prompt).toMatchObject({ systemPrompt: expect.stringContaining('Do not call ralph_request_decision') });
		expect(dnd.tool.description).toBe(normal.tool.description);
		expect(dnd.fake.activeTools).toEqual(normal.fake.activeTools);
	});

	test('rejects repeated requests, including a fully documented blocker, without changing loop state', async () => {
		const { ask, fake, fakeCtx } = await start(true);
		const stateCount = fake.entries.length;
		const notificationCount = fakeCtx.notifications.length;
		const rationale = [
			'Checked: tests and public docs; the existing endpoint cannot meet the requirement.',
			'Recommendation: add a narrowly scoped API instead of changing the endpoint in place.',
			'Blocked: cannot expose the new data to external callers without owner authorization.',
			'Risk: the existing endpoint cannot provide the required data, and the new exposure is not yet authorized.'
		].join('\n');
		for (const context of [rationale, undefined, rationale]) {
			const result = await ask(context);
			expect(result.terminate).toBeUndefined();
			expect(result.content[0]!.text).toContain('Do Not Disturb: decision request rejected');
			expect(result.content[0]!.text).toContain('choose a reasonable authorized approach, and verify it');
			expect(result).toMatchObject({ details: { rejected: true } });
		}
		expect(fake.entries).toHaveLength(stateCount);
		expect(fakeCtx.notifications).toHaveLength(notificationCount);
		expect(fakeCtx.widgets.get('ralph-decision')).toBeUndefined();
		expect(fake.userMessages).toHaveLength(1);
	});

	test('turning Do Not Disturb off restores normal decision requests', async () => {
		const { ask, fake, fakeCtx } = await start(true);
		expect(await ask()).toMatchObject({ details: { rejected: true } });
		await fake.commands.get('ralph')!.handler('dnd off', fakeCtx.ctx);
		expect((await ask()).terminate).toBe(true);
		expect(fakeCtx.widgets.has('ralph-decision')).toBe(true);
	});
});

describe('ralph-loop extension (goal loop prompts)', () => {
	const GOAL_PLANNING = `# ralph v2

G "Rewrite the app" open
GB
  - Port the routes.
  - Port the state.
`;

	const GOAL_EXECUTION = `# ralph v2

G "Rewrite the app" open
GB
  - Port the routes.
  - Port the state.

T 1 - "Port the routes."

T 2 - "Port the state."
`;

	const GOAL_REEVALUATION = `# ralph v2

G "Rewrite the app" open
GB
  - Port the routes.
  - Port the state.

T 1 - "Port the routes."
D 1

T 2 - "Port the state."
D 2
`;

	async function startGoalLoop(content: string, goal = true) {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await writeFile(autoFile(), content);
		await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });
		await fake.commands.get('ralph')!.handler(`start${goal ? ' --goal' : ''}`, fakeCtx.ctx);
		return { fake, fakeCtx };
	}

	test('planning prompt: goal open, zero tasks', async () => {
		const { fake } = await startGoalLoop(GOAL_PLANNING);
		const prompt = fake.userMessages[0].text;
		expect(prompt).toContain('Run the Ralph goal loop');
		expect(prompt).toContain('The goal (status: open):');
		expect(prompt).toContain('Port the routes.');
		expect(prompt).toContain('Port the state.');
		expect(prompt).toContain('The goal is open and the backlog has no tasks yet.');
		expect(prompt).toContain('Decompose the goal into small, ordered tasks');
		expect(prompt).toContain('Create a new list with ralph_todo action "new-list"');
		expect(prompt).toContain('record every task with action "add-many"');
		expect(prompt).toContain('start the first task immediately in this context');
		expect(prompt).toContain('action "next"');
		expect(prompt).toContain('complete the task with a concise note');
	});

	test('execution prompt: goal open, open tasks', async () => {
		const { fake } = await startGoalLoop(GOAL_EXECUTION);
		const prompt = fake.userMessages[0].text;
		expect(prompt).toContain('Run the Ralph goal loop');
		expect(prompt).toContain('The goal (status: open):');
		expect(prompt).toContain('You are executing the goal');
		expect(prompt).toContain('keep the plan honest');
		expect(prompt).toContain("add or adjust tasks to the plan's list");
		expect(prompt).toContain('Never add a task whose only purpose is verifying work that is already complete');
		// The task workflow is the task prompt plus the goal context.
		expect(prompt).toContain('action "next"');
		expect(prompt).toContain('complete the task with a concise note');
		expect(prompt).not.toContain('planning iteration');
		expect(prompt).not.toContain('This is a re-evaluation iteration');
	});

	test('execution prompt: an over-cap goal checkpoint is injected truncated with the full-note pointer', async () => {
		const note = `Checkpoint state. ${'word '.repeat(120)}tail-marker`;
		const content = `# ralph v2

G "Rewrite the app" open
GB
  - Port the routes.
GC 1
  ${note}

T 1 - "Port the routes."
`;
		expect(note.length).toBeGreaterThan(600);
		const { fake } = await startGoalLoop(content);
		const prompt = fake.userMessages[0].text;
		expect(prompt).toContain('Goal checkpoint (iteration 1):');
		expect(prompt).toContain('… (full note via ralph_goal show)');
		expect(prompt).toContain('target fresh checks');
		// The tail is out of the injected prompt; the full note stays on disk.
		expect(prompt).not.toContain('tail-marker');
	});

	test('re-evaluation prompt: goal open, tasks exist, none open', async () => {
		const { fake } = await startGoalLoop(GOAL_REEVALUATION);
		const prompt = fake.userMessages[0].text;
		expect(prompt).toContain('Run the Ralph goal loop');
		expect(prompt).toContain('This is a re-evaluation iteration: the goal is open and every planned task is complete.');
		expect(prompt).toContain('Verify every acceptance criterion of the goal against the repository');
		expect(prompt).toContain("add tasks for the missing work to the plan's list");
		expect(prompt).toContain('complete the goal with ralph_goal');
		expect(prompt).not.toContain('action "next"');
	});

	test('goal prompt labels the acceptance criteria when the body does not', async () => {
		const { fake } = await startGoalLoop(GOAL_REEVALUATION);
		const prompt = fake.userMessages[0].text;
		expect(prompt).toContain('Acceptance criteria: the goal body does not label them explicitly');
	});

	test('goal prompt keeps a body-provided acceptance-criteria label without adding another', async () => {
		const labeled = GOAL_REEVALUATION.replace('GB\n  - Port the routes.', 'GB\n  Acceptance criteria:\n  - Port the routes.');
		const { fake } = await startGoalLoop(labeled);
		const prompt = fake.userMessages[0].text;
		expect(prompt).toContain('Acceptance criteria:');
		expect(prompt).not.toContain('does not label them explicitly');
	});

	test('task-less goal iterations checkpoint via ralph_goal', async () => {
		const { fake, fakeCtx } = await startGoalLoop(GOAL_PLANNING);

		// The planning iteration settles at/above the context threshold.
		fakeCtx.usagePercent.value = 55;
		await fake.fire('agent_settled', fakeCtx.ctx);

		const prompt = fake.userMessages.at(-1)!.text;
		expect(fake.userMessages).toHaveLength(2);
		expect(statusLine(fakeCtx.widgets)).toContain('checkpointing');
		expect(fake.entries.filter((entry) => entry.customType === 'ralph-loop-state').at(-1)!.data).toMatchObject({ mode: 'goal', iteration: 1 });
		expect(prompt).toContain('ralph_goal checkpoint');
		const goal = fake.tools.get('ralph_goal') as { execute: (...args: unknown[]) => Promise<unknown> };
		await goal.execute('g', { action: 'checkpoint', note: 'Next: finish planning.' }, undefined, undefined, fakeCtx.ctx);
		expect(prompt).not.toContain('ralph_todo');

		// Settling the checkpoint advances to a fresh goal iteration.
		await fake.fire('agent_settled', fakeCtx.ctx);
		await flush();
		expect(fake.userMessages).toHaveLength(3);
		expect(fake.entries.filter((entry) => entry.customType === 'ralph-loop-state').at(-1)!.data).toMatchObject({ mode: 'goal', iteration: 2 });
		expect(fake.customMessages.some((m) => m.message.customType === 'ralph-loop-context-boundary')).toBe(true);
	});

	test('goal execution iterations finish up at the context budget', async () => {
		const { fake, fakeCtx } = await startGoalLoop(GOAL_EXECUTION);

		fakeCtx.usagePercent.value = 55;
		await fake.fire('agent_settled', fakeCtx.ctx);

		const prompt = fake.userMessages.at(-1)!.text;
		expect(prompt).toContain('Finish up now');
		expect(prompt).toContain('ralph_todo (action "checkpoint"');
		expect(prompt).not.toContain('ralph_goal');
	});

	test('task-mode prompt is unchanged when the backlog has a goal', async () => {
		const { fake } = await startGoalLoop(GOAL_EXECUTION, false);
		const prompt = fake.userMessages[0].text;
		expect(prompt).toContain('Run the Ralph loop for this repository');
		expect(prompt).not.toContain('goal loop');
		expect(prompt).not.toContain('planning iteration');
		expect(prompt).not.toContain('re-evaluation iteration');
		expect(prompt).not.toContain('executing the goal');
	});
});

describe('ralph-loop extension (ralph_goal tool)', () => {
	const GOAL_OPEN = `# ralph v2

G "Rewrite the app" open
GB
  - Port the routes.
  - Port the state.
`;

	const GOAL_OPEN_WITH_TASK = `# ralph v2

G "Rewrite the app" open
GB
  - Port the routes.

T 1 - "Port the routes."
`;

	const GOAL_OPEN_TASKS_DONE = `# ralph v2

G "Rewrite the app" open
GB
  - Port the routes.

T 1 - "Port the routes."
D 1
`;

	const GOAL_CLAIMED = `# ralph v2

G "Rewrite the app" claimed
GE "All routes render."
`;

	const GOAL_CLAIMED_WITH_TASK = `# ralph v2

G "Rewrite the app" claimed
GE "All routes render."

T 1 - "Port the routes."
`;

	const GOAL_DONE = `# ralph v2

G "Rewrite the app" done
GE "All routes render."
`;

	type GoalTool = {
		execute: (
			id: string,
			params: Record<string, unknown>,
			signal: unknown,
			onUpdate: unknown,
			ctx: unknown
		) => Promise<{ content: Array<{ type: string; text: string }>; terminate?: boolean }>;
	};

	const goalTool = (fake: ReturnType<typeof createFakePi>): GoalTool => {
		const tool = fake.tools.get('ralph_goal') as GoalTool | undefined;
		expect(tool).toBeDefined();
		return tool!;
	};

	async function startLoopWith(content: string, mode: 'goal' | 'tasks' = 'goal') {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await writeFile(autoFile(), content);
		await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });
		await fake.commands.get('ralph')!.handler(`start${mode === 'goal' ? ' --goal' : ''}`, fakeCtx.ctx);
		return { fake, fakeCtx, run: (params: Record<string, unknown>) => goalTool(fake).execute('t', params, undefined, undefined, fakeCtx.ctx) };
	}

	async function proposalSession() {
		const fake = createFakePi();
		extension(fake.pi as never);
		const ui = createFakeCtx(dir);
		await fake.fire('session_start', ui.ctx, { reason: 'startup' });
		// Exercise the standard editor/confirm fallback as well as the terminal overlay.
		ui.ctx.mode = 'rpc';
		const propose = (body = 'Draft') => goalTool(fake).execute('g', { action: 'propose', body }, undefined, undefined, ui.ctx);
		return { fake, ui, propose };
	}

	function draftPreview(ui: FakeCtx, width = 80) {
		const widget = ui.widgets.get('ralph-goal-draft') as
			((tui: unknown, theme: unknown) => { render(width: number): string[] }) | undefined;
		return widget?.({}, fakeTheme).render(width).join('\n');
	}

	test('draft guidance leads to review after clarification, not another permission question', async () => {
		const { fake, ui } = await proposalSession();
		Object.assign(ui.ctx, { hasUI: true, mode: 'tui' });
		const run = (params: Record<string, unknown>) => goalTool(fake).execute('g', params, undefined, undefined, ui.ctx);
		const objective = 'Build a Go-based MCP server exposing SharePoint, Outlook, and Teams with delegated authentication.';
		const body = objective + '\n\n## Acceptance criteria\n\n- `go test ./...` passes\n- Support single sign-on';
		for (const version of [objective, body]) {
			const message = (await run({ action: 'draft', body: version })).content[0].text;
			expect(message).toContain('{"action":"propose"}');
			expect(message).not.toContain('do not reopen');
		}
		expect(ui.customFactories).toHaveLength(0);
		const preview = draftPreview(ui)!;
		expect(preview).toContain('Goal draft · 2 criteria');
		expect(preview.replace(/\s+/g, ' ')).toContain(objective);
		expect(preview).not.toMatch(/##|go test|more lines|\.\.\.|…/);
		expect(draftPreview(ui, 18)).toContain('/ralph draft');
		expect((await run({ action: 'show' })).content[0].text).toContain(body);
		ui.customResultQueue.push({ action: 'chat', commitPolicy: 'task' });
		expect((await run({ action: 'propose' })).content[0].text).toContain('do not reopen');
		expect(ui.customFactories).toHaveLength(1);
		expect(existsSync(autoFile())).toBe(false);
	});

	test('Esc keeps the draft visible and chat can refine it without reopening review', async () => {
		const { fake, ui, propose } = await proposalSession();
		const run = (params: Record<string, unknown>) => goalTool(fake).execute('g', params, undefined, undefined, ui.ctx);
		Object.assign(ui.ctx, { hasUI: true });
		const editors: string[] = [];
		Object.assign(ui.ctx.ui, {
			editor: async (_title: string, value: string) => {
				editors.push(value);
				return editors.length === 1 ? undefined : value;
			},
			confirm: async () => true
		});
		const original = 'Checkout\n\n## Acceptance criteria\n\n- Pay by card';
		expect((await propose(original)).content[0].text).toContain(original);
		await fake.fire('agent_settled', ui.ctx);
		expect(draftPreview(ui)).toContain('Goal draft · 1 criterion\nCheckout');
		expect(draftPreview(ui)).toContain('refine in chat');
		expect(draftPreview(ui)).toContain('/ralph draft');
		expect((await run({ action: 'show' })).content[0].text).toContain(original);

		const revised = original + '\n- Pay by bank\n- Show a receipt\n- Test mobile';
		const updated = await run({ action: 'draft', body: revised });
		expect(updated.content[0].text).toContain('do not reopen');
		expect(editors).toEqual([original]);
		expect(draftPreview(ui)).toContain('4 criteria');
		expect((await run({ action: 'show' })).content[0].text).toContain(revised);
		expect(fake.userMessages).toHaveLength(0);
		expect(existsSync(autoFile())).toBe(false);

		await run({ action: 'propose' });
		expect(editors).toEqual([original, revised]);
		expect(existsSync(autoFile())).toBe(false);
		await fake.fire('agent_settled', ui.ctx);
		expect(readBacklog().goal()?.body).toBe(revised);
		expect(draftPreview(ui)).toBeUndefined();
		expect(fake.userMessages).toHaveLength(1);
	});

	test('declining confirmation keeps submitted edits; /ralph draft reviews them again before starting', async () => {
		const { fake, ui, propose } = await proposalSession();
		Object.assign(ui.ctx, { hasUI: true });
		Object.assign(ui.ctx.ui, { editor: async () => 'My edited goal', confirm: async () => false });
		await propose();
		await fake.fire('agent_settled', ui.ctx);
		expect(draftPreview(ui)).toContain('My edited goal');
		expect(existsSync(autoFile())).toBe(false);
		Object.assign(ui.ctx.ui, {
			editor: async (_title: string, value: string) => { expect(value).toBe('My edited goal'); return value; },
			confirm: async () => true
		});
		await fake.commands.get('ralph')!.handler('draft', ui.ctx);
		expect(readBacklog().goal()?.body).toBe('My edited goal');
		expect(fake.userMessages).toHaveLength(1);
		expect(draftPreview(ui)).toBeUndefined();
	});

	test('reload restores the latest edited draft and chat boundary but never an authorization', async () => {
		const { fake, ui, propose } = await proposalSession();
		Object.assign(ui.ctx, { hasUI: true });
		const edited = 'Edited goal\n\n## Acceptance criteria\n\n- One\n- Two';
		await goalTool(fake).execute('g', { action: 'draft', body: 'Earlier version' }, undefined, undefined, ui.ctx);
		Object.assign(ui.ctx.ui, { editor: async () => edited, confirm: async () => false });
		await propose('Later version');
		ui.branchEntries.push(...fake.entries);
		const count = fake.entries.length;
		await fake.fire('session_start', ui.ctx, { reason: 'reload' });
		expect(fake.entries).toHaveLength(count);
		expect(draftPreview(ui)).toContain('Goal draft · 2 criteria\nEdited goal');
		const run = (params: Record<string, unknown>) => goalTool(fake).execute('g', params, undefined, undefined, ui.ctx);
		expect((await run({ action: 'show' })).content[0].text).toContain(edited);
		expect((await run({ action: 'draft', body: 'Revision' })).content[0].text).toContain('do not reopen');
		Object.assign(ui.ctx.ui, { confirm: async () => true });
		await propose('Revision');
		ui.branchEntries.splice(0, ui.branchEntries.length, ...fake.entries);
		await fake.fire('session_start', ui.ctx, { reason: 'reload' });
		await fake.fire('agent_settled', ui.ctx);
		expect(existsSync(autoFile())).toBe(false);
		expect(fake.userMessages).toHaveLength(0);
		Object.assign(ui.ctx.ui, { editor: async (_: string, value: string) => value });
		await fake.commands.get('ralph')!.handler('draft', ui.ctx);
		expect(readBacklog().goal()?.body).toBe('Revision');
		expect(draftPreview(ui)).toBeUndefined();
		expect(fake.entries.filter(entry => entry.customType === 'ralph-goal-draft').at(-1)?.data).toBeNull();
	});

	test('/ralph draft recovers the last successful pre-upgrade review text; discard prevents resurrection', async () => {
		const { fake, ui } = await proposalSession();
		Object.assign(ui.ctx, { hasUI: true });
		const reply = (text: string, isError = false) => ({
			type: 'message', message: { role: 'toolResult', toolName: 'ralph_goal', isError,
				details: { action: 'draft' }, content: [{ type: 'text', text }] }
		});
		const body = 'Latest objective\n\n## Acceptance criteria\n\n- **Complete**';
		ui.branchEntries.push(reply('Goal draft only — no goal saved. Refine in chat.\n\nEarlier'),
			reply(`Goal draft (not started). The user returned to chat. Refine using draft.\n\n${body}`),
			reply('Failed', true));
		await fake.fire('session_start', ui.ctx, { reason: 'reload' });
		expect(draftPreview(ui)).toBeUndefined();
		const command = fake.commands.get('ralph')!.handler;
		const reviews: string[] = [];
		Object.assign(ui.ctx.ui, { editor: async (_: string, value: string) => { reviews.push(value); } });
		await command('draft', ui.ctx);
		expect(reviews).toEqual([body]);
		expect(draftPreview(ui)).toContain('Latest objective');
		await command('draft discard', ui.ctx);
		ui.branchEntries.push(...fake.entries);
		await fake.fire('session_start', ui.ctx, { reason: 'reload' });
		await command('draft', ui.ctx);
		expect(reviews).toEqual([body]);
		expect(ui.notifications.at(-1)?.message).toContain('No goal draft');
		expect(existsSync(autoFile())).toBe(false);
		expect(fake.userMessages).toHaveLength(0);
	});

	test('discard and switching to a different branch clear the preview without saving or starting', async () => {
		const { fake, ui, propose } = await proposalSession();
		Object.assign(ui.ctx, { hasUI: true });
		Object.assign(ui.ctx.ui, { editor: async () => undefined });
		await propose();
		await fake.commands.get('ralph')!.handler('draft discard', ui.ctx);
		expect(draftPreview(ui)).toBeUndefined();
		await fake.commands.get('ralph')!.handler('draft', ui.ctx);
		expect(ui.notifications.at(-1)?.message).toContain('No goal draft');
		await propose();
		await fake.fire('session_start', ui.ctx, { reason: 'switch' });
		expect(draftPreview(ui)).toBeUndefined();
		expect(existsSync(autoFile())).toBe(false);
		expect(fake.userMessages).toHaveLength(0);
	});

	test('proposal uses the edited text and starts only after confirmation and settle', async () => {
		const { fake, ui, propose } = await proposalSession();
		const final = 'Ship menu\n- Fits on mobile';
		Object.assign(ui.ctx, { hasUI: true });
		Object.assign(ui.ctx.ui, {
			editor: async (_: string, value: string) => { expect(value).toBe('Draft'); return final; },
			confirm: async (_: string, message: string) => {
				expect(message).toContain(final);
				expect(message).toContain('Commit policy: task.');
				return true;
			}
		});
		expect((await propose()).terminate).toBe(true);
		expect(existsSync(autoFile())).toBe(false);
		expect(fake.userMessages).toHaveLength(0);
		await fake.fire('agent_settled', ui.ctx);
		expect(readBacklog().goal()).toMatchObject({ status: 'open', body: final });
		expect(fake.userMessages).toHaveLength(1);
		expect(fake.userMessages[0].text).toContain('Run the Ralph goal loop');
		expect(fake.userMessages[0].text).toContain(final);
		await expect(propose()).rejects.toThrow('already active');
	});

	async function autoProposalSession() {
		const session = await proposalSession();
		const { fake, ui } = session;
		const command = (args: string) => fake.commands.get('ralph')!.handler(args, ui.ctx);
		await command('auto on');
		await writeFile(autoFile(), '# ralph v2\n\nM list "Web"\nM list "API"\n\nT 1 Web "Build cart"\nD 1\nT 2 API "Persist cart"\nT 3 Web "Render totals"\n');
		await command('start');
		expect(statusLine(ui.widgets)).toContain('Ralph (auto): on');
		Object.assign(ui.ctx, { hasUI: true });
		Object.assign(ui.ctx.ui, { editor: async () => 'Edited goal', confirm: async () => true });
		return { ...session, command };
	}

	test('terminal review can edit, return to chat, and reopen without retyping the goal', async () => {
		const { fake, ui, propose, command } = await autoProposalSession();
		ui.ctx.mode = 'tui';
		ui.customResultQueue.push({ action: 'edit', commitPolicy: 'manual' }, { action: 'chat', commitPolicy: 'manual' });
		await propose();
		expect(ui.customFactories).toHaveLength(2);
		expect(ui.customOptions[0]).toMatchObject({ overlay: true, overlayOptions: { width: '100%', maxHeight: '100%' } });
		expect(draftPreview(ui)).toContain('Edited goal');
		expect(readBacklog().goal()).toBeUndefined();
		await fake.fire('agent_settled', ui.ctx);
		expect(statusLine(ui.widgets)).toContain('Ralph (auto): paused');
		expect(lastState(fake)?.commitPolicy).toBe('task');
		expect(fake.entries.some(entry => entry.customType === 'ralph-loop-config')).toBe(false);
		ui.customResultQueue.push({ action: 'start', commitPolicy: 'manual' });
		await command('draft');
		expect(statusLine(ui.widgets)).toContain('Ralph (goal): on');
		expect(lastState(fake)?.commitPolicy).toBe('manual');
		expect(fake.userMessages.at(-1)?.text).toContain('Do not stage, commit or push');
		expect(readBacklog().goal()?.body).toBe('Edited goal');
		expect(draftPreview(ui)).toBeUndefined();
	});

	test('a review choice survives reload and unrelated settings, not a new loop', async () => {
		await rm(join(dir, '.pi', 'ralph-loop.json'));
		const { fake, ui, propose } = await proposalSession();
		Object.assign(ui.ctx, { hasUI: true, mode: 'tui' });
		ui.customResultQueue.push({ action: 'start', commitPolicy: 'manual' });
		await propose();
		expect(lastState(fake)).toBeUndefined();
		await fake.fire('agent_settled', ui.ctx);
		expect(lastState(fake)?.commitPolicy).toBe('manual');
		expect(fake.entries.some(entry => entry.customType === 'ralph-loop-config')).toBe(false);
		ui.branchEntries.push(...fake.entries);
		await fake.fire('session_start', ui.ctx, { reason: 'reload' });
		const view = await openLoopSettings(fake, ui);
		// Change DND, not the configured milestone policy.
		for (const key of ['\x1b[B', '\x1b[B', '\r']) view.handleInput(key);
		expect(lastState(fake)).toMatchObject({ dndMode: true, commitPolicy: 'manual' });
		expect(fake.entries.filter(entry => entry.customType === 'ralph-loop-config').at(-1)?.data).toEqual({ usesScopedSettings: true });
		await flush();
		const command = fake.commands.get('ralph')!.handler;
		await command('stop', ui.ctx);
		await command('start --goal', ui.ctx);
		expect(lastState(fake)).toMatchObject({ enabled: true, commitPolicy: 'milestone' });
	});

	test('changing the configured policy before settle invalidates review even if it matches the selection', async () => {
		const { fake, ui, propose } = await proposalSession();
		Object.assign(ui.ctx, { hasUI: true, mode: 'tui' });
		ui.customResultQueue.push({ action: 'start', commitPolicy: 'manual' });
		await propose();
		const view = await openLoopSettings(fake, ui);
		for (let i = 0; i < 3; i++) view.handleInput('\x1b[B');
		view.handleInput('\r'); // task → manual
		await flush();
		await fake.fire('agent_settled', ui.ctx);
		expect(ui.notifications.at(-1)?.message).toContain('changed during review');
		expect(existsSync(autoFile())).toBe(false);
		expect(fake.userMessages).toHaveLength(0);
	});

	test('an approved auto switch keeps every list and starts only the edited goal at settle', async () => {
		const { fake, ui, propose, command } = await autoProposalSession();
		const tasks = readBacklog().listTasks();
		Object.assign(ui.ctx.ui, {
			confirm: async (title: string, message: string) => {
				expect(title).toContain('Switch from the auto loop');
				expect(message).toContain('Edited goal');
				expect(message).toContain('2 open / 3 tasks');
				expect(message).toContain('[API] Persist cart');
				expect(message).toContain('[Web] Render totals');
				expect(message).not.toContain('Build cart');
				return true;
			}
		});
		expect((await propose()).terminate).toBe(true);
		expect(statusLine(ui.widgets)).toContain('Ralph (auto): on');
		expect(readBacklog().goal()).toBeUndefined();
		await fake.fire('agent_settled', ui.ctx);
		expect(fake.userMessages).toHaveLength(2);
		expect(fake.userMessages.at(-1)?.text).toContain('You are executing the goal');
		expect(fake.userMessages.at(-1)?.text).toContain('Edited goal');
		expect(statusLine(ui.widgets)).toContain('Ralph (goal): on');
		expect(readBacklog().goal()).toMatchObject({ status: 'open', body: 'Edited goal' });
		expect(readBacklog().listTasks()).toEqual(tasks);
		await command('stop');
		expect(statusLine(ui.widgets)).toContain('Ralph: auto');
	});

	test.each([false, true])('first confirmed goal plans with only historical completions (auto stopped: %s)', async (stopAuto) => {
		const { fake, ui, propose, command } = await autoProposalSession();
		const backlog = readBacklog();
		backlog.setDone('2', true);
		backlog.setDone('3', true);
		backlog.save(autoFile());
		if (stopAuto) await command('stop');

		expect((await propose()).terminate).toBe(true);
		await fake.fire('agent_settled', ui.ctx);
		expect(fake.userMessages.at(-1)?.text).toContain('Decompose the goal into small, ordered tasks');
		expect(lastState(fake)).toMatchObject({ baseline: { phase: 'planning' } });
		expect(statusLine(ui.widgets)).toContain('task: 0/0');
		expect(readBacklog().listTasks()).toEqual(backlog.listTasks());

		const todo = fake.tools.get('ralph_todo') as { execute: (...args: unknown[]) => Promise<unknown> };
		const run = (params: Record<string, unknown>) => todo.execute('t', params, undefined, undefined, ui.ctx);
		await run({ action: 'add', category: 'Web', title: 'Implement the new goal' });
		await fake.fire('agent_settled', ui.ctx);
		expect(lastState(fake)).toMatchObject({ baseline: { phase: 'execution' } });
		await run({ action: 'complete', task: '4', note: 'Completed the new plan' });
		await fake.fire('agent_settled', ui.ctx);
		await fake.fire('agent_settled', ui.ctx);
		await flush();
		expect(fake.userMessages.at(-1)?.text).toContain('This is a re-evaluation iteration');
	});

	test('drafting pauses auto across input, budget crossings and reload until confirmed', async () => {
		const { fake, ui } = await autoProposalSession();
		const run = (params: Record<string, unknown>) => goalTool(fake).execute('g', params, undefined, undefined, ui.ctx);
		const before = readBacklog().render();
		await fake.fire('input', ui.ctx, { source: 'interactive', text: 'Draft a new goal' });
		const draft = await run({ action: 'draft', body: 'New goal' });
		expect(draft.content[0].text).toContain('Auto work is paused');
		expect(draft.terminate).toBe(false); // allow a clarification question
		await fake.fire('agent_settled', ui.ctx);
		expect(statusLine(ui.widgets)).toContain('Ralph (auto): paused');
		expect(ui.widgets.get('ralph-paused')).toEqual([expect.stringContaining('refine in chat')]);
		ui.branchEntries.push(...fake.entries);
		await fake.fire('session_start', ui.ctx, { reason: 'reload' });
		expect(await fake.fire('input', ui.ctx, { source: 'interactive', text: 'Include mobile' })).toBeUndefined();
		const prompt = await fake.fire('before_agent_start', ui.ctx, { systemPrompt: 'Base' });
		expect(prompt).toMatchObject({ systemPrompt: expect.stringContaining('paused for goal drafting') });
		await run({ action: 'draft', body: 'Include mobile' });
		ui.usagePercent.value = 75;
		await fake.fire('message_update', ui.ctx);
		await fake.fire('agent_settled', ui.ctx);
		expect(lastState(fake)).toMatchObject({ paused: true, cycleQueued: false });
		expect(fake.userMessages).toHaveLength(1);
		expect(readBacklog().render()).toBe(before);
		Object.assign(ui.ctx.ui, { editor: async (_: string, value: string) => value });
		await run({ action: 'propose' });
		await fake.fire('agent_settled', ui.ctx);
		expect(readBacklog().goal()?.body).toBe('Include mobile');
		expect(statusLine(ui.widgets)).toContain('Ralph (goal): on');
	});

	test('discard ends draft chat without starting work, restoring normal resume on input', async () => {
		const { fake, ui, command } = await autoProposalSession();
		await goalTool(fake).execute('g', { action: 'draft', body: 'Draft' }, undefined, undefined, ui.ctx);
		await fake.fire('agent_settled', ui.ctx);
		await command('status');
		expect(ui.notifications.at(-1)?.message).toContain('paused for goal drafting');
		await command('draft discard');
		expect(draftPreview(ui)).toBeUndefined();
		expect(statusLine(ui.widgets)).toContain('Ralph (auto): paused');
		expect(fake.userMessages).toHaveLength(1);
		expect(await fake.fire('input', ui.ctx, { source: 'interactive', text: 'Continue' })).toMatchObject({ action: 'transform' });
		expect(statusLine(ui.widgets)).toContain('Ralph (auto): on');
	});

	test('explicit resume continues auto; a later ordinary pause does not authorize a switch', async () => {
		const { fake, ui, command, propose } = await autoProposalSession();
		await goalTool(fake).execute('g', { action: 'draft', body: 'Draft' }, undefined, undefined, ui.ctx);
		await fake.fire('agent_settled', ui.ctx);
		await command('resume');
		expect(statusLine(ui.widgets)).toContain('Ralph (auto): on');
		expect(fake.userMessages.at(-1)?.text).toContain('resumed Ralph');
		await command('pause');
		await expect(propose()).rejects.toThrow('not paused');
		expect(await fake.fire('input', ui.ctx, { source: 'interactive', text: 'Continue' })).toMatchObject({ action: 'transform' });
	});

	test('/ralph draft reviews a saved draft from an ordinary auto pause without resuming work', async () => {
		const { fake, ui, command, propose } = await autoProposalSession();
		await goalTool(fake).execute('g', { action: 'draft', body: 'Saved draft' }, undefined, undefined, ui.ctx);
		await command('resume');
		await command('pause');
		ui.branchEntries.push(...fake.entries);
		await fake.fire('session_start', ui.ctx, { reason: 'reload' });
		const turns = fake.userMessages.length;
		const before = readBacklog().render();
		await expect(propose()).rejects.toThrow('not paused');
		ui.ctx.mode = 'tui';
		ui.customResultQueue.push({ action: 'chat', commitPolicy: 'task' });
		await command('draft');
		expect(ui.customFactories).toHaveLength(1);
		expect(readBacklog().render()).toBe(before);
		expect(await fake.fire('input', ui.ctx, { source: 'interactive', text: 'Clarify the scope' })).toBeUndefined();
		expect(lastState(fake)).toMatchObject({ paused: true, draftPaused: true });
		expect(fake.userMessages).toHaveLength(turns);
		ui.customResultQueue.push({ action: 'start', commitPolicy: 'task' });
		await command('draft');
		expect(readBacklog().goal()?.body).toBe('Saved draft');
		expect(fake.userMessages).toHaveLength(turns + 1);
		expect(statusLine(ui.widgets)).toContain('Ralph (goal): on');
	});

	test('/ralph draft cannot bypass an outstanding handoff while paused', async () => {
		const { fake, ui, command } = await autoProposalSession();
		await goalTool(fake).execute('g', { action: 'draft', body: 'Saved draft' }, undefined, undefined, ui.ctx);
		await command('resume');
		await command('pause');
		ui.usagePercent.value = 75;
		await fake.fire('agent_settled', ui.ctx);
		expect(lastState(fake)).toMatchObject({ paused: true, cycleQueued: true });
		await command('draft');
		expect(ui.notifications.at(-1)?.message).toContain('/ralph stop before /ralph draft');
		expect(readBacklog().goal()).toBeUndefined();
		expect(draftPreview(ui)).toContain('Saved draft');
		await command('stop');
		await command('draft');
		expect(readBacklog().goal()?.body).toBe('Edited goal');
	});

	test('cancelling the draft or declining the switch ends the turn and pauses auto', async () => {
		const { fake, ui, propose } = await autoProposalSession();
		const before = readBacklog().render();
		for (const edited of [undefined, 'Edited goal']) {
			Object.assign(ui.ctx.ui, { editor: async () => edited, confirm: async () => false });
			const result = await propose();
			expect(result.terminate).toBe(true);
			expect(result.content[0].text).toContain('cancelled');
			expect(draftPreview(ui)).toContain(edited ?? 'Draft');
			await fake.fire('agent_settled', ui.ctx);
			expect(readBacklog().render()).toBe(before);
			expect(statusLine(ui.widgets)).toContain('Ralph (auto): paused');
			expect(fake.userMessages).toHaveLength(1);
		}
	});

	test('a stale task preview cannot authorize a switch or stop the auto loop', async () => {
		const { fake, ui, propose } = await autoProposalSession();
		await propose();
		const changed = readBacklog();
		changed.addTask({ category: 'Web', title: 'New requirement' });
		changed.save(autoFile());
		await fake.fire('agent_settled', ui.ctx);
		expect(ui.notifications.at(-1)?.message).toContain('changed during review');
		expect(readBacklog().render()).toBe(changed.render());
		expect(statusLine(ui.widgets)).toContain('Ralph (auto): on');
		expect(fake.userMessages).toHaveLength(1);
	});

	test('an aborted switch or a stop followed by restart consumes the confirmation', async () => {
		const { fake, ui, propose, command } = await autoProposalSession();
		await propose();
		await fake.fire('agent_settled', ui.ctx, { aborted: true });
		await fake.fire('agent_settled', ui.ctx);
		expect(readBacklog().goal()).toBeUndefined();
		await propose();
		await command('stop');
		await command('start');
		await fake.fire('agent_settled', ui.ctx);
		expect(readBacklog().goal()).toBeUndefined();
		expect(statusLine(ui.widgets)).toContain('Ralph (auto): on');
	});

	test('a pending auto handoff takes precedence over a goal proposal', async () => {
		const { fake, ui, propose } = await autoProposalSession();
		ui.usagePercent.value = 75;
		await fake.fire('message_update', ui.ctx);
		await expect(propose()).rejects.toThrow('handing off');
		expect(readBacklog().goal()).toBeUndefined();
		expect(statusLine(ui.widgets)).toContain('finishing');
	});

	test('noninteractive, blank, cancelled and declined proposals do not write or start', async () => {
		const { fake, ui, propose } = await proposalSession();
		await expect(propose()).rejects.toThrow('interactive');
		Object.assign(ui.ctx, { hasUI: true });
		await expect(propose('  ')).rejects.toThrow('non-empty');
		let confirms = 0;
		Object.assign(ui.ctx.ui, { confirm: async () => { confirms++; return false; } });
		for (const result of [undefined, '  ', 'Edited']) {
			Object.assign(ui.ctx.ui, { editor: async () => result });
			expect((await propose()).content[0].text).toContain('cancelled');
			await fake.fire('agent_settled',ui.ctx);
		}
		expect(confirms).toBe(1);
		expect(existsSync(autoFile())).toBe(false);
		expect(fake.userMessages).toHaveLength(0);
	});

	test('approval allows a new draft; only confirmed start archives the old plan and resets planning', async () => {
		const { fake, ui } = await proposalSession();
		const command = (args: string) => fake.commands.get('ralph')!.handler(args, ui.ctx);
		const run = (params: Record<string, unknown>) => goalTool(fake).execute('g', params, undefined, undefined, ui.ctx);
		await writeFile(autoFile(), GOAL_OPEN_TASKS_DONE);
		await command('start --goal');
		await run({ action: 'complete', note: 'Verified all routes.' });
		await command('approve');
		const approved = readBacklog().goal();
		expect(approved?.status).toBe('done');
		const before = await readFile(autoFile());
		Object.assign(ui.ctx, { hasUI: true });
		const body = 'Make the pipeline easier to change';
		await command('auto on');
		await run({ action: 'draft', body });
		expect(statusLine(ui.widgets)).toContain('auto paused for draft');
		const turns = fake.userMessages.length;
		ui.usagePercent.value = 75;
		await fake.fire('message_update', ui.ctx);
		await fake.fire('agent_settled', ui.ctx);
		expect(fake.userMessages).toHaveLength(turns);
		expect((await run({ action: 'show' })).content[0].text).toContain(body);
		Object.assign(ui.ctx.ui, {
			editor: async (_: string, value: string) => value,
			confirm: async (title: string, message: string) => {
				expect(title).toContain('Archive the approved goal');
				expect(message).toContain('1 completed task in Goal history');
				expect(message).toContain('Starts a fresh plan');
				return false;
			}
		});
		await run({ action: 'propose' });
		await fake.fire('agent_settled', ui.ctx);
		expect(await readFile(autoFile())).toEqual(before);
		ui.branchEntries.push(...fake.entries);
		await fake.fire('session_start', ui.ctx, { reason: 'reload' });
		expect(draftPreview(ui)).toContain(body);
		expect(fake.userMessages).toHaveLength(turns);
		expect(lastState(fake)?.enabled).toBe(false);
		Object.assign(ui.ctx.ui, { confirm: async () => true });
		await command('draft');
		const fresh = readBacklog();
		expect(fresh.goal()).toMatchObject({ status: 'open', body, evidence: null });
		expect(fresh.goalHistoryCount()).toBe(1);
		expect(fresh.archivedGoal(0)?.goal).toEqual(approved);
		expect(fresh.archivedGoal(0)?.tasks[0]?.title).toBe('Port the routes.');
		expect(fresh.counts().total).toBe(0);
		expect(statusLine(ui.widgets)).toContain('task: 0/0');
		expect(draftPreview(ui)).toBeUndefined();
		expect(fake.userMessages.at(-1)?.text).toContain('Decompose the goal into small, ordered tasks');
		expect(fake.userMessages.at(-1)?.text).not.toContain('Port the routes.');
		await expect(run({ action: 'complete', note: 'Too early' })).rejects.toThrow('re-evaluation');
		const todo = fake.tools.get('ralph_todo') as { execute: (...args: unknown[]) => Promise<unknown> };
		await todo.execute('t', { action: 'add', title: 'Simplify pipeline' }, undefined, undefined, ui.ctx);
		expect(statusLine(ui.widgets)).toContain('task: 1/1');
		expect(readBacklog().findTaskByNumber('1')?.title).toBe('Simplify pipeline');
		expect(readBacklog().archivedGoal(0)?.goal).toEqual(approved);
	});

	test('a confirmed follow-up rechecks the approved backlog at settle, then carries only reviewed open work', async () => {
		const { fake, ui, propose } = await proposalSession();
		const previous = Backlog.parse(GOAL_DONE + '\nT 1 Web "Finished"\nD 1\n');
		previous.save(autoFile());
		Object.assign(ui.ctx, { hasUI: true });
		const messages: string[] = [];
		Object.assign(ui.ctx.ui, {
			editor: async () => 'Follow-up',
			confirm: async (_: string, message: string) => { messages.push(message); return true; }
		});
		await propose();
		previous.addTask({ category: 'API', title: 'Keep this open' });
		previous.setCheckpoint('2', 'Already started', 1);
		previous.save(autoFile());
		await fake.fire('agent_settled', ui.ctx);
		expect(ui.notifications.at(-1)?.message).toContain('changed during review');
		expect(readBacklog().goalHistoryCount()).toBe(0);
		expect(readBacklog().render()).toBe(previous.render());
		await propose();
		expect(messages[1]).toContain('[API] Keep this open');
		expect(messages[1]).not.toContain('Finished');
		expect(readBacklog().goal()?.status).toBe('done');
		await fake.fire('agent_settled', ui.ctx);
		expect(readBacklog().goalHistoryCount()).toBe(1);
		expect(readBacklog().listTasks()).toEqual([previous.findTaskByNumber('2')!]);
		expect(fake.userMessages.at(-1)?.text).toContain('You are executing the goal');
	});

	test('open and claimed goals cannot be displaced by a draft or proposal', async () => {
		const { fake, ui, propose } = await proposalSession();
		Object.assign(ui.ctx, { hasUI: true });
		for (const content of [GOAL_OPEN_TASKS_DONE, GOAL_CLAIMED]) {
			const existing = Backlog.parse(content);
			existing.save(autoFile());
			await expect(goalTool(fake).execute('g', { action: 'draft', body: 'New goal' }, undefined, undefined, ui.ctx)).rejects.toThrow('already has a goal');
			await expect(propose()).rejects.toThrow('already has a goal');
			expect(readBacklog().goalHistoryCount()).toBe(0);
			expect(readBacklog().goal()).toEqual(existing.goal());
		}
	});

	test('an interrupted approval is consumed; a concurrent goal cannot be overwritten', async () => {
		const { fake, ui, propose } = await proposalSession();
		Object.assign(ui.ctx, { hasUI:true });
		Object.assign(ui.ctx.ui, { editor:async () => 'Draft', confirm:async () => true });
		await propose();
		await fake.fire('agent_settled',ui.ctx,{aborted:true});
		await fake.fire('agent_settled',ui.ctx);
		expect(existsSync(autoFile())).toBe(false);
		await propose();
		await writeFile(autoFile(), GOAL_OPEN);
		await fake.fire('agent_settled',ui.ctx);
		expect(readBacklog().goal()?.body).toContain('Port the routes.');
		await expect(propose()).rejects.toThrow('already has a goal');
		expect(fake.userMessages).toHaveLength(0);
	});

	test('show works outside a loop on TODO.ralph', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });
		await writeFile(autoFile(), GOAL_OPEN);

		const run = (params: Record<string, unknown>) => goalTool(fake).execute('t', params, undefined, undefined, fakeCtx.ctx);
		const shown = await run({ action: 'show' });
		expect(shown.content[0]!.text).toContain('Goal (status: open)');
		expect(shown.content[0]!.text).toContain('Port the routes.');
		expect(shown.content[0]!.text).toContain('Port the state.');
		expect(shown.content[0]!.text).not.toContain('Evidence');
		expect(shown.content[0]!.text).not.toContain('Checkpoint');

		// A done goal shows its completion evidence.
		await writeFile(autoFile(), GOAL_DONE);
		const done = await run({ action: 'show' });
		expect(done.content[0]!.text).toContain('(status: done)');
		expect(done.content[0]!.text).toContain('Evidence: All routes render.');
	});

	test('show reports a missing goal, a missing file, and a non-ralph file', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });
		const run = (params: Record<string, unknown>) => goalTool(fake).execute('t', params, undefined, undefined, fakeCtx.ctx);

		await writeFile(autoFile(), RALPH_V1);
		const noGoal = await run({ action: 'show' });
		expect(noGoal.content[0]!.text).toContain('No goal in');

		await rm(autoFile());
		await expect(run({ action: 'show' })).rejects.toThrow(/No Ralph backlog/);

		await writeFile(autoFile(), '# Plain\n\n- [ ] task\n');
		await expect(run({ action: 'show' })).rejects.toThrow(/not a ralph-format backlog/);
	});

	test('show targets the active loop’s backlog', async () => {
		const { fake, run } = await startLoopWith(GOAL_OPEN);

		const shown = await run({ action: 'show' });
		expect(shown.content[0]!.text).toContain('(status: open)');
		expect(shown.content[0]!.text).not.toContain('Evidence');
		expect(fake.userMessages.length).toBe(1);
	});

	test('checkpoint requires an active goal loop and a note', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });
		await writeFile(autoFile(), GOAL_OPEN);
		const run = (params: Record<string, unknown>) => goalTool(fake).execute('t', params, undefined, undefined, fakeCtx.ctx);

		// No loop at all.
		await expect(run({ action: 'checkpoint', note: 'x' })).rejects.toThrow(/active Ralph loop/);

		// A task-mode loop is not a goal loop.
		const taskLoop = await startLoopWith(GOAL_OPEN_WITH_TASK, 'tasks');
		await expect(taskLoop.run({ action: 'checkpoint', note: 'x' })).rejects.toThrow(/active goal loop/);

		// A goal loop still needs the note.
		const goalLoop = await startLoopWith(GOAL_OPEN);
		await expect(goalLoop.run({ action: 'checkpoint' })).rejects.toThrow(/requires a note/);
	});

	test('checkpoint replaces the single goal checkpoint in the file', async () => {
		const { run } = await startLoopWith(GOAL_OPEN);
		const file = () => readBacklog();

		const first = await run({ action: 'checkpoint', note: 'Plan drafted; next: review the routes.' });
		expect(first.content[0]!.text).toContain('Checkpoint recorded for the goal (iteration 1)');
		let goal = file().goal()!;
		expect(goal.checkpoint).toBe('Plan drafted; next: review the routes.');
		expect(goal.checkpointIteration).toBe(1);

		// The checkpoint is replaced, never stacked.
		const second = await run({ action: 'checkpoint', note: 'Plan reviewed; next: start execution.' });
		expect(second.content[0]!.text).toContain('(iteration 1)');
		goal = file().goal()!;
		expect(goal.checkpoint).toBe('Plan reviewed; next: start execution.');
		expect(goal.checkpointIteration).toBe(1);
	});

	test('checkpoint over the cap is stored whole but the result asks for a condensed re-recording', async () => {
		const { run } = await startLoopWith(GOAL_OPEN);
		const file = () => readBacklog();

		const long = 'x'.repeat(650);
		const over = await run({ action: 'checkpoint', note: long });
		expect(over.content[0]!.text).toContain('Checkpoint recorded for the goal (iteration 1)');
		expect(over.content[0]!.text).toContain('Your checkpoint is 650 chars (guideline: 600)');
		expect(over.content[0]!.text).toContain('re-record a condensed one');
		expect(file().goal()!.checkpoint).toBe(long);

		// Under the cap: no feedback.
		const under = await run({ action: 'checkpoint', note: 'Next: start execution.' });
		expect(under.content[0]!.text).not.toContain('guideline');
	});

	test('complete requires an active goal loop, an open goal, no open tasks, and evidence', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });
		await writeFile(autoFile(), GOAL_OPEN);
		const run = (params: Record<string, unknown>) => goalTool(fake).execute('t', params, undefined, undefined, fakeCtx.ctx);

		// No loop at all.
		await expect(run({ action: 'complete', note: 'verified' })).rejects.toThrow(/active Ralph loop/);

		// A task-mode loop is not a goal loop.
		const taskLoop = await startLoopWith(GOAL_OPEN_WITH_TASK, 'tasks');
		await expect(taskLoop.run({ action: 'complete', note: 'verified' })).rejects.toThrow(/active goal loop/);

		// Open tasks block completion; the file is untouched.
		const openTasks = await startLoopWith(GOAL_OPEN_WITH_TASK);
		await expect(openTasks.run({ action: 'complete', note: 'verified' })).rejects.toThrow(/1 task still open/);
		expect(readBacklog().goal()?.status).toBe('open');

		// Missing evidence is refused before any state change.
		const noEvidence = await startLoopWith(GOAL_OPEN_TASKS_DONE);
		await expect(noEvidence.run({ action: 'complete' })).rejects.toThrow(/verification evidence/);

		// A claimed goal cannot be completed again.
		const claimed = await startLoopWith(GOAL_CLAIMED);
		await expect(claimed.run({ action: 'complete', note: 'verified' })).rejects.toThrow(/complete requires open/);

		// A claimed goal (from a pending approval) cannot be completed again
		// either: complete only claims; the approval flow confirms.
		const finished = await startLoopWith(GOAL_OPEN_TASKS_DONE);
		await finished.run({ action: 'complete', note: 'verified' });
		await expect(finished.run({ action: 'complete', note: 'verified' })).rejects.toThrow(/complete requires open/);
	});

	test('complete claims the goal, blocks the loop, and terminates the turn', async () => {
		const { fakeCtx, run } = await startLoopWith(GOAL_OPEN_TASKS_DONE);

		const result = await run({ action: 'complete', note: 'All criteria verified: bun test green.' });
		// The turn terminates so the model cannot act before the user answers.
		expect(result.terminate).toBe(true);
		expect(result.content[0]!.text).toContain('claimed');
		expect(result.content[0]!.text).toContain('/ralph approve');
		expect(result.content[0]!.text).toContain('All criteria verified: bun test green.');
		expect(result.content[0]!.text).toContain('ralph_goal with action "withdraw"');

		// The goal is claimed (not done) with the evidence in the file.
		const goal = readBacklog().goal()!;
		expect(goal.status).toBe('claimed');
		expect(goal.evidence).toBe('All criteria verified: bun test green.');

		// The loop is blocked: the status shows waiting, the decision widget is
		// set, and the user is notified.
		expect(statusLine(fakeCtx.widgets)).toContain('Ralph (goal): waiting');
		expect(fakeCtx.widgets.has('ralph-decision')).toBe(true);
		expect(fakeCtx.notifications.at(-1)?.message).toContain('paused');
	});

	test('a legacy auto-approval config uses Do Not Disturb and leaves goal approval to the user', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await writeFile(
			join(dir, '.pi', 'ralph-loop.json'),
			`${JSON.stringify({ contextThresholds: {}, autoApproveDecisions: true, maxIterations: 10 }, null, '\t')}\n`
		);
		await writeFile(autoFile(), GOAL_OPEN_TASKS_DONE);
		await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });
		await fake.commands.get('ralph')!.handler('start --goal', fakeCtx.ctx);
		const run = (params: Record<string, unknown>) => goalTool(fake).execute('t', params, undefined, undefined, fakeCtx.ctx);

		expect(fake.userMessages.at(-1)?.text).toContain('Do Not Disturb is on');
		const result = await run({ action: 'complete', note: 'All criteria verified: bun test green.' });
		expect(result.terminate).toBe(true);
		expect(result.content[0]!.text).toContain('/ralph approve');
		await expect(run({ action: 'confirm' })).rejects.toThrow(/Only the user/);
		const resolve = fake.tools.get('ralph_resolve_decision') as GoalTool;
		await expect(resolve.execute('t', { resolution: 'Goal approved' }, undefined, undefined, fakeCtx.ctx)).rejects.toThrow(/Only the user/);
		const goal = readBacklog().goal()!;
		expect(goal.status).toBe('claimed');
		expect(goal.evidence).toBe('All criteria verified: bun test green.');
		expect(statusLine(fakeCtx.widgets)).toContain('waiting (dnd');

		await fake.commands.get('ralph')!.handler('approve', fakeCtx.ctx);
		expect(readBacklog().goal()?.status).toBe('done');
	});

	test('DND goal review over budget: approving the goal does not leak the deferred finish-up into a later loop', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await writeFile(
			join(dir, '.pi', 'ralph-loop.json'),
			`${JSON.stringify({ contextThresholds: {}, dndMode: true, maxIterations: 10 }, null, '\t')}\n`
		);
		await writeFile(autoFile(), GOAL_OPEN_TASKS_DONE);
		await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });
		await fake.commands.get('ralph')!.handler('start --goal', fakeCtx.ctx);
		const run = (params: Record<string, unknown>) => goalTool(fake).execute('t', params, undefined, undefined, fakeCtx.ctx);

		// Claim the goal: the loop blocks for the user's review.
		await run({ action: 'complete', note: 'All criteria verified: bun test green.' });
		expect(statusLine(fakeCtx.widgets)).toContain('waiting (dnd');

		// An over-budget settle while the claim review is pending queues the
		// finish-up as deferred durable state (no prompt — the review is live).
		fakeCtx.usagePercent.value = 55;
		await fake.fire('agent_settled', fakeCtx.ctx);
		await flush();
		expect((fake.entries.filter((e) => e.customType === 'ralph-loop-state') as Array<{ data: Record<string, unknown> }>).at(-1)!.data).toMatchObject({
			blocked: true,
			cycleQueued: true,
			cycleReason: 'context-limit'
		});

		// The user approves the goal: the loop stops. The review goes through
		// /ralph approve, never through ralph_resolve_decision, so the deferred
		// recording prompt is orphaned by the stop — it must be cleared.
		await fake.commands.get('ralph')!.handler('approve', fakeCtx.ctx);
		expect(readBacklog().goal()?.status).toBe('done');
		expect(statusLine(fakeCtx.widgets)).not.toContain('waiting');

		// A later task loop (DND off) must not inherit the stale deferral:
		// resolving a normal decision must not steer a "Finish up now"
		// recording into it.
		await writeFile(
			join(dir, '.pi', 'ralph-loop.json'),
			`${JSON.stringify({ contextThresholds: {}, maxIterations: 10 }, null, '\t')}\n`
		);
		await fake.fire('session_start', fakeCtx.ctx, { reason: 'reload' });
		await writeFile(autoFile(), RALPH_V1);
		await fake.commands.get('ralph')!.handler('start', fakeCtx.ctx);
		const ask = fake.tools.get('ralph_request_decision') as GoalTool;
		await ask.execute('t', { question: 'Which approach?' }, undefined, undefined, fakeCtx.ctx);
		const messagesBefore = fake.userMessages.length;
		const resolve = fake.tools.get('ralph_resolve_decision') as GoalTool;
		await resolve.execute('t', { resolution: 'approach B' }, undefined, undefined, fakeCtx.ctx);
		expect(fake.userMessages.slice(messagesBefore).some((m) => m.text.includes('Finish up now'))).toBe(false);
	});

	test('withdraw of an over-budget claim review re-delivers the deferred finish-up instead of skipping the recording', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await writeFile(
			join(dir, '.pi', 'ralph-loop.json'),
			`${JSON.stringify({ contextThresholds: {}, dndMode: true, maxIterations: 10 }, null, '\t')}\n`
		);
		await writeFile(autoFile(), GOAL_OPEN_TASKS_DONE);
		await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });
		await fake.commands.get('ralph')!.handler('start --goal', fakeCtx.ctx);
		const run = (params: Record<string, unknown>) => goalTool(fake).execute('t', params, undefined, undefined, fakeCtx.ctx);
		const stateEntry = () => (fake.entries.filter((e) => e.customType === 'ralph-loop-state') as Array<{ data: Record<string, unknown> }>).at(-1)!.data;

		await run({ action: 'complete', note: 'All criteria verified: bun test green.' });
		expect(statusLine(fakeCtx.widgets)).toContain('waiting (dnd');

		// An over-budget settle while the claim review is pending queues the
		// finish-up with its prompt deferred.
		fakeCtx.usagePercent.value = 55;
		await fake.fire('agent_settled', fakeCtx.ctx);
		await flush();
		expect(stateEntry()).toMatchObject({ blocked: true, cycleQueued: true, cycleReason: 'context-limit' });

		// The user asks for changes; the model withdraws the claim in a work
		// turn, unblocking the loop — the deferred prompt was not delivered.
		const transform = (await fake.fire('input', fakeCtx.ctx, {
			text: 'the verification is not run yet',
			source: 'interactive'
		})) as { action: string; text: string } | undefined;
		expect(transform?.text).toContain('/ralph approve');
		await fake.fire('agent_start', fakeCtx.ctx);
		await run({ action: 'withdraw', note: 'Verification not run yet.' });
		expect(statusLine(fakeCtx.widgets)).not.toContain('waiting');

		// The work turn settles with the deferred cycle still queued: the
		// recording prompt is re-delivered instead of consuming the cycle
		// (consuming it would cut the context without the finish-up).
		await fake.fire('message_end', fakeCtx.ctx, { message: { role: 'assistant', stopReason: 'stop' } });
		await fake.fire('agent_settled', fakeCtx.ctx);
		await flush();
		expect(fake.userMessages.at(-1)?.text).toContain('Record a checkpoint now');
		expect(stateEntry()).toMatchObject({ cycleQueued: true, cycleCheckpointing: true });

		// The recording turn settles into the fresh iteration from the cut.
		await run({ action: 'checkpoint', note: 'Still need verification.' });
		fakeCtx.usagePercent.value = 10;
		await fake.fire('message_end', fakeCtx.ctx, { message: { role: 'assistant', stopReason: 'stop' } });
		await fake.fire('agent_settled', fakeCtx.ctx);
		await flush();
		expect(statusLine(fakeCtx.widgets)).toContain('iteration 2/10');
	});

	test('/ralph approve refuses an open goal', async () => {
		const { fake, fakeCtx } = await startLoopWith(GOAL_OPEN);
		await fake.commands.get('ralph')!.handler('approve', fakeCtx.ctx);
		expect(fakeCtx.notifications.at(-1)?.message).toContain('no claimed goal');
		expect(readBacklog().goal()?.status).toBe('open');
	});

	test('/ralph approve marks a claimed goal done even if the loop was stopped', async () => {
		const { fake, fakeCtx } = await startLoopWith(GOAL_CLAIMED);
		expect(fake.userMessages).toHaveLength(0);
		await fake.commands.get('ralph')!.handler('stop', fakeCtx.ctx);
		await fake.commands.get('ralph')!.handler('approve', fakeCtx.ctx);

		const goal = readBacklog().goal()!;
		expect(goal.status).toBe('done');
		expect(goal.evidence).toBe('All routes render.');
	});

	test('withdraw requires an active goal loop, a claimed goal, and a note', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });
		await writeFile(autoFile(), GOAL_CLAIMED);
		const run = (params: Record<string, unknown>) => goalTool(fake).execute('t', params, undefined, undefined, fakeCtx.ctx);

		// No loop at all.
		await expect(run({ action: 'withdraw', note: 'missing' })).rejects.toThrow(/active Ralph loop/);

		// A task-mode loop is not a goal loop.
		const taskLoop = await startLoopWith(GOAL_CLAIMED_WITH_TASK, 'tasks');
		await expect(taskLoop.run({ action: 'withdraw', note: 'missing' })).rejects.toThrow(/active goal loop/);

		// An open goal cannot be withdrawn.
		const open = await startLoopWith(GOAL_OPEN);
		await expect(open.run({ action: 'withdraw', note: 'missing' })).rejects.toThrow(/withdraw requires claimed/);

		// A claimed goal still needs the note.
		const claimed = await startLoopWith(GOAL_CLAIMED);
		await expect(claimed.run({ action: 'withdraw' })).rejects.toThrow(/requires a note/);
	});

	test('withdraw returns a claimed goal to open with the note as checkpoint', async () => {
		const { run } = await startLoopWith(GOAL_CLAIMED);

		const result = await run({ action: 'withdraw', note: 'Criterion 2 not met: the state was not ported.' });
		expect(result.terminate).toBeUndefined();
		expect(result.content[0]!.text).toContain('open again');

		const goal = readBacklog().goal()!;
		expect(goal.status).toBe('open');
		expect(goal.evidence).toBeNull();
		expect(goal.checkpoint).toBe('Criterion 2 not met: the state was not ported.');
	});
});

describe('ralph-loop extension (goal loop stop)', () => {
	const GOAL_NO_TASKS = `# ralph v2

G "Rewrite the app" open
GB
  - Port the routes.
  - Port the state.
`;

	const GOAL_OPEN_TASKS_DONE = `# ralph v2

G "Rewrite the app" open
GB
  - Port the routes.

T 1 - "Port the routes."
D 1
`;

	const GOAL_EXECUTION = `# ralph v2

G "Rewrite the app" open
GB
  - Port the routes.
  - Port the state.

T 1 - "Port the routes."

T 2 - "Port the state."
`;

	type GoalTool = {
		execute: (
			id: string,
			params: Record<string, unknown>,
			signal: unknown,
			onUpdate: unknown,
			ctx: unknown
		) => Promise<{ content: Array<{ type: string; text: string }>; terminate?: boolean }>;
	};

	async function startGoalLoopWith(content: string) {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await writeFile(autoFile(), content);
		await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });
		await fake.commands.get('ralph')!.handler('start --goal', fakeCtx.ctx);
		const goal = fake.tools.get('ralph_goal') as GoalTool;
		const todo = fake.tools.get('ralph_todo') as GoalTool;
		return {
			fake,
			fakeCtx,
			run: (params: Record<string, unknown>) => goal.execute('t', params, undefined, undefined, fakeCtx.ctx),
			todo: (params: Record<string, unknown>) => todo.execute('t', params, undefined, undefined, fakeCtx.ctx)
		};
	}

	test('goal review status gives way to a pause or newly discovered work', async () => {
		const { fake, fakeCtx, todo } = await startGoalLoopWith(GOAL_OPEN_TASKS_DONE);
		const command = fake.commands.get('ralph')!.handler;
		await command('pause', fakeCtx.ctx);
		expect(statusLine(fakeCtx.widgets)).toContain('Ralph (goal): paused');
		await command('resume', fakeCtx.ctx);
		expect(statusLine(fakeCtx.widgets)).toContain('Ralph (goal): reviewing goal');
		await todo({ action: 'complete', task: '1', kind: 'reopen', note: 'Missing route' });
		expect(statusLine(fakeCtx.widgets)).toContain('Ralph (goal): on');
	});

	test('the goal loop waits after settling and stops on user approval', async () => {
		const { fake, fakeCtx, run } = await startGoalLoopWith(GOAL_OPEN_TASKS_DONE);

		// The re-evaluation iteration verifies the goal and claims it: the loop
		// blocks pending the user's approval and the turn terminates.
		const result = await run({ action: 'complete', note: 'All criteria verified: bun test green.' });
		expect(result.terminate).toBe(true);
		expect(statusLine(fakeCtx.widgets)).toContain('Ralph (goal): waiting');

		// The blocked turn settles: nothing cycles, nothing stops.
		await fake.fire('agent_settled', fakeCtx.ctx);
		await flush();
		expect(statusLine(fakeCtx.widgets)).toContain('Ralph (goal): waiting');

		// The user approves directly; no model call grants approval.
		await fake.commands.get('ralph')!.handler('approve', fakeCtx.ctx);
		await fake.fire('agent_settled', fakeCtx.ctx);
		await flush();

		expect(statusLine(fakeCtx.widgets)).toContain('Ralph (goal): off');
		expect(fakeCtx.notifications.at(-1)?.message).toContain('goal is complete');
	});

	test('user approval stops the loop and preserves multi-line evidence', async () => {
		const { fake, fakeCtx, run } = await startGoalLoopWith(GOAL_OPEN_TASKS_DONE);

		const evidence = 'All criteria verified:\n1. Pure JS: no dependencies.\n2. Duration 54 s: ffprobe PASS.\n3. Audio: no clipping.';
		const result = await run({ action: 'complete', note: evidence });
		expect(result.terminate).toBe(true);

		await fake.commands.get('ralph')!.handler('approve', fakeCtx.ctx);
		await fake.fire('agent_settled', fakeCtx.ctx);
		await flush();

		expect(statusLine(fakeCtx.widgets)).toContain('Ralph (goal): off');
		expect(fakeCtx.notifications.at(-1)?.message).toContain('goal is complete');
		expect(readBacklog().goal()?.evidence).toBe(evidence);
		for (const notification of fakeCtx.notifications) {
			expect(notification.message).not.toContain('could not read');
		}
	});

	test('agent_settled stops the goal loop when a planning iteration makes no progress', async () => {
		const { fake, fakeCtx } = await startGoalLoopWith(GOAL_NO_TASKS);

		// The planning iteration settles without adding any tasks (no progress).
		await fake.fire('agent_settled', fakeCtx.ctx);
		await flush();

		expect(statusLine(fakeCtx.widgets)).toContain('Ralph (goal): off');
		expect(fakeCtx.notifications.at(-1)?.message).toContain('made no progress');
	});

	test('agent_settled stops the goal loop when a re-evaluation iteration makes no progress', async () => {
		const { fake, fakeCtx } = await startGoalLoopWith(GOAL_OPEN_TASKS_DONE);

		// The re-evaluation iteration settles without adding tasks or completing the goal.
		await fake.fire('agent_settled', fakeCtx.ctx);
		await flush();

		expect(statusLine(fakeCtx.widgets)).toContain('Ralph (goal): off');
		expect(fakeCtx.notifications.at(-1)?.message).toContain('made no progress');
	});

	test('the initial plan continues once in place; later plan growth still cycles under task isolation', async () => {
		const { fake, fakeCtx } = await startGoalLoopWith(GOAL_NO_TASKS);
		await writeFile(autoFile(), GOAL_EXECUTION);
		fakeCtx.usagePercent.value = 10;
		await fake.fire('agent_settled', fakeCtx.ctx);
		expect(fake.userMessages.at(-1)?.text).toContain('Continue the loop');
		expect(statusLine(fakeCtx.widgets)).toContain('iteration 1/10');

		await writeFile(autoFile(), GOAL_EXECUTION + '\nT 3 - "Third task"\n');
		await fake.fire('agent_settled', fakeCtx.ctx);
		const prompt = fake.userMessages.at(-1)?.text;
		expect(prompt).toContain('plan was just updated');
		expect(prompt).toContain('action "checkpoint"');
		expect(prompt).toContain('Do not add a completion log entry');
		await fake.fire('agent_settled', fakeCtx.ctx);
		await flush();
		expect(statusLine(fakeCtx.widgets)).toContain('iteration 2/10');
		expect(fake.userMessages.at(-1)?.text).toContain('You are executing the goal');
	});

	test('planning cannot claim a goal before or immediately after completing the plan', async () => {
		const { fake, call, settle, state } = await freshLoop(GOAL_NO_TASKS, true);
		const claim = () => call({ action: 'complete', note: 'Verified routes and state' }, 'ralph_goal');
		await expect(claim()).rejects.toThrow(/re-evaluation/);
		expect(readBacklog().goal()?.status).toBe('open');

		await call({ action: 'add', category: 'Plan', title: 'Port the app' });
		await call({ action: 'next' });
		await call({ action: 'complete', task: '1', note: 'Verified routes and state' });
		await expect(claim()).rejects.toThrow(/re-evaluation/);
		expect(readBacklog().goal()?.status).toBe('open');
		await settle();
		expect(fake.userMessages.at(-1)?.text).toContain('The goal phase changed');
		await settle();
		expect(state()).toMatchObject({ iteration: 2 });
		expect(fake.userMessages.at(-1)?.text).toContain('This is a re-evaluation iteration');
	});

	test('without scripts, execution must still stop for fresh review after the final task', async () => {
		const { fake, call, settle, state } = await freshLoop(GOAL_EXECUTION, true);
		await call({ action: 'complete', task: '1', note: 'Verified routes' });
		await call({ action: 'complete', task: '2', note: 'Verified state' });
		const claim = () => call({ action: 'complete', note: 'Verified routes and state' }, 'ralph_goal');
		await expect(claim()).rejects.toThrow(/re-evaluation/);
		expect(readBacklog().goal()?.status).toBe('open');

		await settle();
		await settle();
		expect(state()).toMatchObject({ iteration: 2 });
		expect(fake.userMessages.at(-1)?.text).toContain('This is a re-evaluation iteration');
		await claim();
		expect(readBacklog().goal()?.status).toBe('claimed');
	});

	test('a mid-run budget cut after planning checkpoints the task and resumes it', async () => {
		const { fake, ui, call, settle } = await freshLoop(GOAL_NO_TASKS, true);
		await call({ action: 'add', category: 'Plan', title: 'Port the routes' });
		await call({ action: 'next' });
		ui.usagePercent.value = 75;
		await fake.fire('message_update', ui.ctx);
		expect(fake.userMessages.at(-1)?.text).toContain('use ralph_todo (action "checkpoint"');
		await call({ action: 'checkpoint', task: '1', note: 'Route repro in test.ts' });
		await settle();
		expect(fake.userMessages.at(-1)?.text).toContain('Route repro in test.ts');
	});

	test('agent_settled does not cycle when tasks are edited without changing the open set', async () => {
		const { fake, fakeCtx } = await startGoalLoopWith(GOAL_EXECUTION);

		// The execution iteration rewords a task (same ids, same open set) and settles.
		const edited = GOAL_EXECUTION.replace('T 1 - "Port the routes."', 'T 1 - "Port the HTTP routes."');
		await writeFile(autoFile(), edited);
		fakeCtx.usagePercent.value = 10;
		await fake.fire('agent_settled', fakeCtx.ctx);
		await flush();

		// No cycle: the open set is unchanged, so no recording turn and no fresh iteration.
		expect(statusLine(fakeCtx.widgets)).toContain('Ralph (goal): on');
		expect(statusLine(fakeCtx.widgets)).toContain('iteration 1/10');
		expect(fake.userMessages.length).toBe(1);
		expect(fakeCtx.notifications.some((n) => n.message.includes('made no progress'))).toBe(false);
	});

	test('finishing the plan while recording defers the claim to fresh review and user approval', async () => {
		const { fake, fakeCtx, run, todo } = await startGoalLoopWith(GOAL_EXECUTION);

		// The execution iteration settles at/above the context threshold: a
		// context-limit cycle is queued (recording), not a stall.
		fakeCtx.usagePercent.value = 55;
		await fake.fire('agent_settled', fakeCtx.ctx);
		await flush();
		expect(statusLine(fakeCtx.widgets)).toContain('finishing');

		// Completing the plan during recording does not turn this iteration into a review.
		await todo({ action: 'complete', task: '1', note: 'done' });
		await todo({ action: 'complete', task: '2', note: 'done' });
		const claim = () => run({ action: 'complete', note: 'All criteria verified: bun test green.' });
		await expect(claim()).rejects.toThrow(/re-evaluation/);
		expect(readBacklog().goal()?.status).toBe('open');
		await fake.fire('message_end', fakeCtx.ctx, { message: { role: 'assistant', stopReason: 'stop' } });
		await fake.fire('agent_settled', fakeCtx.ctx);
		await flush();

		expect(fake.userMessages.at(-1)?.text).toContain('This is a re-evaluation iteration');
		expect(statusLine(fakeCtx.widgets)).toContain('iteration 2/10');
		const result = await claim();
		expect(result.terminate).toBe(true);
		expect(readBacklog().goal()?.status).toBe('claimed');
		await fake.fire('agent_settled', fakeCtx.ctx);
		await flush();
		expect(statusLine(fakeCtx.widgets)).toContain('Ralph (goal): waiting');

		// The user approves the claim.
		await fake.commands.get('ralph')!.handler('approve', fakeCtx.ctx);
		await fake.fire('agent_settled', fakeCtx.ctx);
		await flush();

		expect(readBacklog().goal()?.status).toBe('done');
		expect(statusLine(fakeCtx.widgets)).toContain('Ralph (goal): off');
		expect(fakeCtx.notifications.at(-1)?.message).toContain('goal is complete');
	});
});

describe('ralph-loop extension (/ralph home view)', () => {
	beforeEach(async () => {
		await writeFile(join(dir, 'TODO.md'), RALPH_MD);
	});

	test('Home shows live usage, edits settings in place, and pauses and resumes the active loop', async () => {
		initTheme();
		const fake = createFakePi();
		extension(fake.pi as never);
		const ui = createFakeCtx(dir);
		await fake.fire('session_start', ui.ctx, { reason: 'startup' });
		const ralph = fake.commands.get('ralph')!;
		await ralph.handler('import TODO.md', ui.ctx);
		await ralph.handler('', ui.ctx);
		let closed = false;
		const view = ui.customFactories[0]!({ requestRender: () => {} }, fakeTheme, undefined, () => { closed = true; }) as {
			render(width: number): string[]; handleInput(data: string): void;
		};
		const text = () => view.render(100).join('\n');
		expect(text()).toContain('Idle · auto off');
		expect(text()).not.toContain('p: pause');
		await ralph.handler('start', ui.ctx);
		ui.usagePercent.value = 25;
		expect(text()).toContain('Running · tasks');
		expect(text()).toContain('Iteration 1/');
		expect(text()).toContain('25% /');
		expect(text()).toContain('p: pause');
		view.handleInput('j');
		view.handleInput('c');
		await flush();
		expect(text()).toContain('Ralph configuration');
		expect(text()).toContain('[Loop]');
		expect(text()).not.toContain('Compaction mode');
		view.handleInput('\t');
		expect(text()).toContain('[Context]');
		view.handleInput('\x1b[B');
		view.handleInput('\r');
		view.handleInput('\x15');
		view.handleInput('65.5');
		view.handleInput('\r');
		view.handleInput('\x1b');
		expect(text()).toContain('> General');
		expect(text()).toContain('25% / 65.5%');
		expect(statusLine(ui.widgets)).toContain('context: ███░░░░░░░ 25% / 65.5%');
		expect(closed).toBe(false);
		view.handleInput('p');
		expect(text()).toContain('Paused · tasks');
		expect(text()).toContain('p: resume');
		view.handleInput('p');
		expect(closed).toBe(true);
		expect(fake.userMessages.at(-1)?.text).toContain('resumed Ralph');
		await flush();
	});

	test('bare /ralph opens the home view for the active loop; enter opens the task view, q closes it', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });
		const ralph = fake.commands.get('ralph')!;
		await ralph.handler('import TODO.md', fakeCtx.ctx);
		await ralph.handler('start', fakeCtx.ctx);

		// One overlay hosts both stages, so the chat scroll position is
		// untouched and the stages swap without the chat flashing through.
		await ralph.handler('', fakeCtx.ctx);
		expect(fakeCtx.customFactories.length).toBe(1);
		expect(fakeCtx.customOptions[0]).toEqual({
			overlay: true,
			overlayOptions: { width: '100%', maxHeight: '90%' }
		});
		let closed: string | undefined;
		const component = fakeCtx.customFactories[0]!({ requestRender: () => {} }, fakeTheme, undefined, (r?: string) => {
			closed = r;
		}) as { render: (width: number) => string[]; handleInput: (data: string) => void };
		// The home view shows the list rows (the import stamped "General");
		// with no goal the (all) row is highlighted first.
		const home = component.render(100).join('\n');
		expect(home).toContain('Ralph home — test-session.db');
		expect(home).toContain('> (all) — 2 open / 3 total');
		expect(home).toContain('General — 2 open / 3 total');
		// Enter on (all) opens the unchanged task view.
		component.handleInput('\r');
		const rendered = component.render(100).join('\n');
		expect(rendered).toContain('Ralph backlog — test-session.db');
		expect(rendered).toContain('Establish a clean local developer contract.');
		// No separate completion log section in the view.
		expect(rendered).not.toContain('Completion log');
		component.handleInput('q');
		expect(closed).toBe('quit');
	});

	for (const [name, cancel] of [
		['CSI-u Escape', '\x1b[27u'],
		['configured Ctrl+X', '\x18']
	] as const) {
		test(`${name} backs out of task body → form → list → overview → closes`, async () => {
			const fake = createFakePi();
			extension(fake.pi as never);
			const fakeCtx = createFakeCtx(dir);
			await writeFile(autoFile(), RALPH_V1);
			await startLoop(fake, fakeCtx);
			const original = renderFile();
			await fake.commands.get('ralph')!.handler('', fakeCtx.ctx);
			const keybindings = new KeybindingsManager(TUI_KEYBINDINGS,
				cancel === '\x18' ? { 'tui.select.cancel': 'ctrl+x' } : {});
			let closes = 0;
			const host = fakeCtx.customFactories[0]!(
				{ terminal: { rows: 24 }, requestRender: () => {} }, fakeTheme, keybindings, () => { closes++; }
			) as { render: (width: number) => string[]; handleInput: (data: string) => void };
			const text = () => host.render(100).join('\n');
			expect(text()).toContain('Ralph home');
			if (cancel === '\x18') {
				host.handleInput('\x1b[27u'); // Escape is no longer the configured cancel.
				expect(closes).toBe(0);
			}
			host.handleInput('\r'); // open the (all) list
			host.handleInput('e');
			host.handleInput('\t');
			host.handleInput('\r'); // edit body
			expect(text()).toContain('esc: back to form');
			host.handleInput('unsaved body');
			host.handleInput(cancel);
			expect(text()).toContain('enter: edit body');
			expect(text()).not.toContain('unsaved body');
			host.handleInput(cancel);
			expect(text()).toContain('Ralph backlog');
			expect(text()).not.toContain('ctrl+s: save');
			host.handleInput(cancel);
			expect(text()).toContain('Ralph home');
			expect(closes).toBe(0);
			host.handleInput(cancel);
			expect(closes).toBe(1);
			expect(renderFile()).toBe(original);
			expect(statusLine(fakeCtx.widgets)).toContain('Ralph: on');
		});
	}

	for (const keys of [
		{
			name: 'terminal-protocol navigation', bindings: {},
			down: '\x1b[1;1B', up: '\x1bOA', tab: '\x1b[9u', enter: '\x1b[13u'
		},
		{
			name: 'remapped navigation',
			bindings: {
				'tui.select.down': 'ctrl+n', 'tui.select.up': 'ctrl+p',
				'tui.select.confirm': 'ctrl+f', 'tui.input.submit': 'ctrl+f', 'tui.input.tab': 'ctrl+t'
			},
			down: '\x0e', up: '\x10', tab: '\x14', enter: '\x06'
		}
	] as const) {
		test(`${keys.name} works across overview, task list and edit fields`, async () => {
			const fake = createFakePi();
			extension(fake.pi as never);
			const fakeCtx = createFakeCtx(dir);
			await writeFile(autoFile(), '# ralph v2\n\nT 1 Alpha "First task"\nB 1\n  Original body\n\nT 2 Beta "Second task"\n');
			await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });
			await fake.commands.get('ralph')!.handler('', fakeCtx.ctx);
			const host = fakeCtx.customFactories[0]!(
				{ terminal: { rows: 24 }, requestRender: () => {} }, fakeTheme,
				new KeybindingsManager(TUI_KEYBINDINGS, keys.bindings), () => {}
			) as { render: (width: number) => string[]; handleInput: (data: string) => void };
			const text = () => host.render(100).join('\n');
			host.handleInput(keys.down);
			expect(text()).toContain('> Alpha');
			host.handleInput(keys.up);
			expect(text()).toContain('> (all)');
			host.handleInput(keys.enter);
			expect(text()).toContain('Ralph backlog');
			host.handleInput(keys.down);
			expect(text()).toContain('> [ ] + 2 Second task');
			host.handleInput(keys.up);
			expect(text()).toContain('> [ ] + 1 First task');
			host.handleInput('e');
			host.handleInput(keys.down);
			expect(text()).toContain('enter: edit body');
			host.handleInput(keys.up);
			expect(text()).toContain('jk/↑↓: field');
			host.handleInput(keys.tab);
			expect(text()).toContain('enter: edit body');
			host.handleInput('\x1b[9;2u'); // Shift+Tab returns to Title.
			expect(text()).toContain('jk/↑↓: field');
			host.handleInput(keys.enter); // editing Title
			host.handleInput('!');
			host.handleInput(keys.down); // confirm Title and move to Body
			expect(text()).toContain('enter: edit body');
			host.handleInput(keys.up);
			host.handleInput(keys.enter);
			expect(text()).toContain('enter: confirm');
			host.handleInput(keys.tab); // tab also leaves an actively edited field
			host.handleInput(keys.enter); // body editor
			expect(text()).toContain('esc: back to form');
			host.handleInput(keys.enter); // newline, not submit/close
			host.handleInput('Second line');
			host.handleInput('\x13'); // save body
			host.handleInput('\x13'); // save form
			await flush();
			expect(readBacklog().listTasks()[0]!.title).toBe('First task!');
			expect(readBacklog().listTasks()[0]!.body).toBe('Original body\nSecond line');
		});
	}

	test('opens the task view scoped to the list chosen in the home view', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });
		const ralph = fake.commands.get('ralph')!;
		await ralph.handler('import TODO.md', fakeCtx.ctx);
		const reclassified = readBacklog();
		reclassified.updateTaskById(1, { category: 'dossier' });
		reclassified.updateTaskById(2, { category: 'dossier' });
		reclassified.updateTaskById(3, { category: 'auth' });
		reclassified.save(autoFile());
		await ralph.handler('start --category dossier', fakeCtx.ctx);

		await ralph.handler('', fakeCtx.ctx);
		const component = fakeCtx.customFactories[0]!({ requestRender: () => {} }, fakeTheme, undefined, () => {}) as {
			render: (width: number) => string[];
			handleInput: (data: string) => void;
		};
		// Rows: (all), dossier, auth (first-appearance order). Highlight
		// dossier and open it.
		component.handleInput('j');
		component.handleInput('\r');
		const rendered = component.render(100).join('\n');
		expect(rendered).toContain('category "dossier"');
		expect(rendered).toContain('Establish a clean local developer contract.');
		expect(rendered).not.toContain('Add sign-in.');
	});

	test('shows the lists with counts; enter opens the task view for each list', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });
		const ralph = fake.commands.get('ralph')!;

		await importTodo(fake, fakeCtx, 'import TODO.md --category General');
		await writeFile(
			join(dir, 'EMAIL.md'),
			`# Email backlog\n\n## Priority 1 — email\n\n- [ ] **E1.1 Fetch mail.**\n`
		);
		await importTodo(fake, fakeCtx, 'import EMAIL.md --category Email');

		// The home view opens on the lists; selecting one swaps to the view
		// scoped to it (the same overlay).
		await ralph.handler('', fakeCtx.ctx);
		expect(fakeCtx.customFactories.length).toBe(1);
		expect(fakeCtx.customOptions[0]).toEqual({ overlay: true, overlayOptions: { width: '100%', maxHeight: '90%' } });
		const host = fakeCtx.customFactories[0]!({ requestRender: () => {} }, fakeTheme, undefined, () => {}) as {
			render: (width: number) => string[];
			handleInput: (data: string) => void;
		};
		// The home view shows one row per list with open/total counts.
		const homeText = host.render(100).join('\n');
		expect(homeText).toContain('Ralph home — test-session.db');
		expect(homeText).toContain('> (all) — 3 open / 4 total');
		expect(homeText).toContain('General — 2 open / 3 total');
		expect(homeText).toContain('Email — 1 open / 1 total');
		expect(homeText).toContain('R: rename list');
		// Like the task view: pinned to the top, padded to 90% of the
		// terminal height, key hints on the bottom line.
		const homeLines = host.render(100);
		expect(homeLines.length).toBe(Math.max(10, Math.floor((process.stdout.rows ?? 40) * 0.9)));
		expect(homeLines[0]).toContain('Ralph home');
		expect(homeLines[homeLines.length - 1]).toContain('q: quit');
		// Selecting a list swaps to the view scoped to it (same overlay).
		host.handleInput('j'); // General
		host.handleInput('\r');
		expect(host.render(100).join('\n')).toContain('category "General"');
		expect(host.render(100).join('\n')).not.toContain('Fetch mail.');

		// Picking the second list scopes the view to it.
		fakeCtx.customFactories.length = 0;
		await ralph.handler('', fakeCtx.ctx);
		const second = fakeCtx.customFactories[0]!({ requestRender: () => {} }, fakeTheme, undefined, () => {}) as {
			render: (width: number) => string[];
			handleInput: (data: string) => void;
		};
		second.handleInput('j'); // General
		second.handleInput('j'); // Email
		second.handleInput('\r');
		const rendered = second.render(100).join('\n');
		expect(rendered).toContain('category "Email"');
		expect(rendered).toContain('Fetch mail.');
		expect(rendered).not.toContain('Establish a clean local developer contract.');

		// Escape in the view goes back to the home view inside the same
		// overlay; q in the home view closes it.
		fakeCtx.customFactories.length = 0;
		await ralph.handler('', fakeCtx.ctx);
		let closed = false;
		let result: string | undefined;
		const component = fakeCtx.customFactories[0]!({ requestRender: () => {} }, fakeTheme, undefined, (r?: string) => {
			closed = true;
			result = r;
		}) as { render: (width: number) => string[]; handleInput: (data: string) => void };
		component.handleInput('j');
		component.handleInput('\r'); // open the General view
		component.handleInput('\x1b'); // back to the home view
		expect(component.render(100).join('\n')).toContain('Ralph home');
		expect(closed).toBe(false);
		component.handleInput('q');
		expect(closed).toBe(true);
		expect(result).toBeUndefined();

		// Re-opening a list from the home view swaps back to the view.
		component.handleInput('\r'); // (all) row
		expect(component.render(100).join('\n')).toContain('Ralph backlog — test-session.db');
	});

	test('R renames the highlighted list from the home view', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });
		const ralph = fake.commands.get('ralph')!;

		await importTodo(fake, fakeCtx, 'import TODO.md --category General');
		await writeFile(
			join(dir, 'EMAIL.md'),
			`# Email backlog\n\n## Priority 1 — email\n\n- [ ] **E1.1 Fetch mail.**\n`
		);
		await importTodo(fake, fakeCtx, 'import EMAIL.md --category Email');

		// The home view opens; close it after the rename round.
		await ralph.handler('', fakeCtx.ctx);
		const home = fakeCtx.customFactories[0]!({ requestRender: () => {} }, fakeTheme, undefined, () => {}) as {
			render: (width: number) => string[];
			handleInput: (data: string) => void;
		};

		// Highlight General; R starts the inline rename prefilled with its
		// name. Appending and pressing enter saves it to disk.
		home.handleInput('j');
		home.handleInput('R');
		home.handleInput('2');
		home.handleInput('\r');
		await flush();
		const onDisk = readBacklog();
		expect(onDisk.categories()).toEqual(['General2', 'Email']);
		expect(onDisk.listTasks().find((t) => t.title === 'Establish a clean local developer contract.')?.category).toBe('General2');
		// The home view shows the renamed list in place with a saved notice.
		const renamed = home.render(100).join('\n');
		expect(renamed).toContain('> General2 — 2 open / 3 total');
		expect(renamed).toContain('saved');

		// Colliding names are refused: the row keeps its name, nothing is written.
		home.handleInput('R');
		for (let i = 0; i < 'General2'.length; i += 1) home.handleInput('\x7f');
		for (const ch of 'Email') home.handleInput(ch);
		home.handleInput('\r');
		await flush();
		const after = readBacklog();
		expect(after.categories()).toEqual(['General2', 'Email']);
		expect(home.render(100).join('\n')).toContain('not saved');

		// Escape cancels the inline rename.
		home.handleInput('R');
		home.handleInput('x');
		home.handleInput('\x1b');
		expect(home.render(100).join('\n')).toContain('> General2 — 2 open / 3 total');
	});

	test('falls back to the session ralph file; errors without TUI', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });
		const ralph = fake.commands.get('ralph')!;

		// No loop, no session backlog: an empty backlog is created and the
		// view opens on it.
		await ralph.handler('', fakeCtx.ctx);
		expect(fakeCtx.customFactories.length).toBe(1);
		expect(readBacklog().categories()).toEqual([]);

		// An explicit Markdown file argument has no todo entries; the view
		// suggests importing it instead.
		fakeCtx.customFactories.length = 0;
		fakeCtx.notifications.length = 0;
		await ralph.handler('TODO.md', fakeCtx.ctx);
		expect(fakeCtx.customFactories.length).toBe(0);
		expect(fakeCtx.notifications.at(-1)?.message).toBe('Todo entries empty. Import data with /ralph import');

		// After the import, bare /ralph opens the session backlog.
		await ralph.handler('import TODO.md', fakeCtx.ctx);
		fakeCtx.customFactories.length = 0;
		// The import stamped the "General" list; opening it shows the view.
		await ralph.handler('', fakeCtx.ctx);
		const host = fakeCtx.customFactories[0]!({ requestRender: () => {} }, fakeTheme, undefined, () => {}) as {
			render: (width: number) => string[];
			handleInput: (data: string) => void;
		};
		host.handleInput('\r');
		expect(host.render(100).join('\n')).toContain('Ralph backlog — test-session.db');

		// Missing file: error notification, no view.
		fakeCtx.notifications.length = 0;
		fakeCtx.customFactories.length = 0;
		await ralph.handler('missing.md', fakeCtx.ctx);
		expect(fakeCtx.customFactories.length).toBe(0);
		expect(fakeCtx.notifications.at(-1)?.message).toContain('Could not read missing.md');

		// Non-TUI mode: bare /ralph shows the usage, a file argument errors.
		fakeCtx.notifications.length = 0;
		(fakeCtx.ctx as { mode: string }).mode = 'rpc';
		await ralph.handler('', fakeCtx.ctx);
		expect(fakeCtx.customFactories.length).toBe(0);
		expect(fakeCtx.notifications.at(-1)?.message).toContain('Usage: /ralph');
		await ralph.handler('TODO.md', fakeCtx.ctx);
		expect(fakeCtx.customFactories.length).toBe(0);
		expect(fakeCtx.notifications.at(-1)?.message).toContain('Unknown subcommand');
	});

	test('edits from the task view are written back to the backlog file', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });
		const ralph = fake.commands.get('ralph')!;
		await importTodo(fake, fakeCtx, 'import TODO.md --category General');

		await ralph.handler('', fakeCtx.ctx);
		// The home view opens first; opening the (all) row swaps to the view.
		const component = fakeCtx.customFactories[0]!({ requestRender: () => {} }, fakeTheme, undefined, () => {}) as {
			handleInput: (data: string) => void;
		};
		component.handleInput('\r');
		component.handleInput('a');
		component.handleInput('\r'); // enter starts editing the form
		for (const ch of 'New task from the view') component.handleInput(ch);
		component.handleInput('\x13'); // Ctrl+S saves the form
		await flush();
		expect(readBacklog().listTasks().map((t) => t.title)).toContain('New task from the view');
	});

	test('s starts a loop scoped to the chosen list through the shared start path', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });
		const ralph = fake.commands.get('ralph')!;

		await importTodo(fake, fakeCtx, 'import TODO.md --category General');
		await writeFile(join(dir, 'EMAIL.md'), `# Email backlog\n\n## Priority 1 — email\n\n- [ ] **E1.1 Fetch mail.**\n`);
		await importTodo(fake, fakeCtx, 'import EMAIL.md --category Email');

		await ralph.handler('', fakeCtx.ctx);
		let closed: string | undefined;
		const component = fakeCtx.customFactories[0]!({ requestRender: () => {} }, fakeTheme, undefined, (r?: string) => {
			closed = r;
		}) as { handleInput: (data: string) => void };
		component.handleInput('j'); // General
		component.handleInput('j'); // Email
		component.handleInput('\r'); // open it
		component.handleInput('s');
		component.handleInput('y');
		expect(closed).toBe('quit');
		await flush();

		// The loop started on the Email list with the same validation as /ralph start.
		const prompt = fake.userMessages.at(-1)?.text ?? '';
		expect(prompt).toContain('Run the Ralph loop');
		expect(prompt).toContain('category "Email"');
		expect(statusLine(fakeCtx.widgets)).toContain('category: Email');
	});

	test('the home view refreshes after a task-view round renames a list', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });
		const ralph = fake.commands.get('ralph')!;
		await importTodo(fake, fakeCtx, 'import TODO.md --category General');

		const created: unknown[] = [];
		fakeCtx.customControl.factoryHook = (component) => created.push(component);
		const handler = ralph.handler('', fakeCtx.ctx);
		await new Promise((resolve) => setTimeout(resolve, 50));
		const host = created[0] as { render: (width: number) => string[]; handleInput: (data: string) => void };
		// Open the General view, rename the list from the view, and go back
		// to the home view.
		host.handleInput('j');
		host.handleInput('\r');
		host.handleInput('R');
		host.handleInput('x');
		host.handleInput('\r');
		await flush();
		host.handleInput('\x1b');
		// The home view re-read the file: the list is renamed.
		expect(host.render(100).join('\n')).toContain('Generalx — 2 open / 3 total');
		host.handleInput('q');
		await handler;
		fakeCtx.customControl.factoryHook = undefined;
	});

	test('dispatch: subcommands stay, a bare /ralph and a file argument open the home view', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });
		const ralph = fake.commands.get('ralph')!;
		await importTodo(fake, fakeCtx, 'import TODO.md --category General');

		// Bare /ralph opens the home view on the conventional backlog.
		await ralph.handler('', fakeCtx.ctx);
		expect(fakeCtx.customFactories.length).toBe(1);
		expect(
			(fakeCtx.customFactories[0]!({ requestRender: () => {} }, fakeTheme, undefined, () => {}) as { render: (w: number) => string[] }).render(100).join('\n')
		).toContain('Ralph home — test-session.db');

		// A first argument that is not a subcommand is a backlog file.
		fakeCtx.customFactories.length = 0;
		await ralph.handler('', fakeCtx.ctx);
		expect(fakeCtx.customFactories.length).toBe(1);
		expect(
			(fakeCtx.customFactories[0]!({ requestRender: () => {} }, fakeTheme, undefined, () => {}) as { render: (w: number) => string[] }).render(100).join('\n')
		).toContain('Ralph home — test-session.db');

		// Known subcommands are untouched: start still starts the task loop.
		fakeCtx.customFactories.length = 0;
		await ralph.handler('start', fakeCtx.ctx);
		expect(fakeCtx.customFactories.length).toBe(0);
		expect(statusLine(fakeCtx.widgets)).toContain('Ralph: on');

		// The command description and argument completions no longer offer
		// the removed todos subcommand.
		const command = fake.commands.get('ralph') as unknown as {
			description: string;
			getArgumentCompletions: (prefix: string) => Array<{ value: string }> | null;
		};
		expect(command.description).not.toContain('todos');
		expect(command.description).not.toContain('reload');
		expect(command.getArgumentCompletions('rel')).toBeNull();
		for (const prefix of ['', 't', 's', 'i', 'st', 're', 'co']) {
			const values = (command.getArgumentCompletions(prefix) ?? []).map((o) => o.value);
			expect(values).not.toContain('todos');
		}
		expect((command.getArgumentCompletions('') ?? []).map((o) => o.value)).toEqual([
			'start',
			'new',
			'rollover',
			'import',
			'set-goal',
			'draft',
			'approve',
			'reject',
			'review',
			'next',
			'dnd',
			'auto',
			'pause',
			'resume',
			'stop',
			'status',
			'workers',
			'config'
		]);
	});

	test('bare /ralph follows a persisted pre-migration .ralph state path to its .db sibling', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		// The session's backlog exists only as the migrated SQLite database;
		// the persisted loop state (from before the SQLite migration) still
		// records the legacy .ralph name.
		Backlog.parse(RALPH_V1).save(autoFile());
		fakeCtx.branchEntries.push({
			type: 'custom',
			customType: 'ralph-loop-state',
			data: {
				enabled: true,
				mode: 'auto',
				todoPath: join(agentDir, 'ralph', 'test-session.ralph'),
				baselineTodo: '',
				contextThreshold: 0.5,
				cycleQueued: false,
				maxIterations: 10
			}
		});
		await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });
		const ralph = fake.commands.get('ralph')!;
		await ralph.handler('', fakeCtx.ctx);
		expect(
			fakeCtx.notifications.some((n) => n.message.startsWith('No backlog found'))
		).toBe(false);
		expect(fakeCtx.customFactories.length).toBe(1);
		expect(
			(fakeCtx.customFactories[0]!({ requestRender: () => {} }, fakeTheme, undefined, () => {}) as { render: (w: number) => string[] }).render(100).join('\n')
		).toContain('Ralph home — test-session.db');
	});
});

const GOAL_H1 = `# Port the complete app

Port the app from the source to the target.

- Criterion one holds.
- Criterion two holds.
`;

const GOAL_PLAIN = `Ship the thing
Criterion one holds.
Criterion two holds.
`;

describe('ralph-loop extension (set-goal command)', () => {
	beforeEach(async () => {
		await writeFile(autoFile(), RALPH_V1);
		await writeFile(join(dir, 'GOAL.md'), GOAL_H1);
	});

	async function setGoal(fake: ReturnType<typeof createFakePi>, fakeCtx: FakeCtx, args: string) {
		await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });
		await fake.commands.get('ralph')!.handler(args, fakeCtx.ctx);
	}

	test('sets the goal from a file; a leading H1 marker is stripped', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);

		await setGoal(fake, fakeCtx, 'set-goal GOAL.md');

		const backlog = readBacklog();
		expect(backlog.goal()?.status).toBe('open');
		expect(backlog.goal()?.body).toBe('Port the complete app\n\nPort the app from the source to the target.\n\n- Criterion one holds.\n- Criterion two holds.');
		// The existing tasks are untouched.
		expect(backlog.counts()).toEqual({ open: 3, total: 3, completed: 0 });
		const notification = fakeCtx.notifications.at(-1)?.message ?? '';
		expect(notification).toContain('Set the goal in');
		expect(notification).toContain('Start the goal loop with: /ralph start --goal');
	});

	test('the whole file is the goal without an H1', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await writeFile(join(dir, 'PLAIN.md'), GOAL_PLAIN);

		await setGoal(fake, fakeCtx, 'set-goal PLAIN.md');

		const backlog = readBacklog();
		expect(backlog.goal()?.body).toBe('Ship the thing\nCriterion one holds.\nCriterion two holds.');
	});

	test('replaces an existing open goal', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);

		await setGoal(fake, fakeCtx, 'set-goal GOAL.md');
		await writeFile(join(dir, 'SECOND.md'), '# Second goal\nSecond body.\n');
		fakeCtx.notifications.length = 0;
		await fake.commands.get('ralph')!.handler('set-goal SECOND.md', fakeCtx.ctx);

		const backlog = readBacklog();
		expect(backlog.goal()?.body).toBe('Second goal\nSecond body.');
		expect(fakeCtx.notifications.at(-1)?.message).toContain('Replaced the goal in');
	});

	test('refuses a claimed goal and leaves the file untouched', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		const claimed = `# ralph v2

G "Old goal" claimed
GE "evidence"

T 1 - "Task one"
`;
		await writeFile(autoFile(), claimed);

		await setGoal(fake, fakeCtx, 'set-goal GOAL.md');

		expect(fakeCtx.notifications.at(-1)?.message).toContain('is claimed — resolve it first');
		// The refusal leaves the backlog content untouched (the file itself may
		// have been migrated to the SQLite form on open).
		expect(renderFile()).toBe(Backlog.parse(claimed).render());
	});

	test('refuses a done goal and leaves the file untouched', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		const done = `# ralph v2

G "Old goal" done
GE "evidence"

T 1 - "Task one"
D 1
`;
		await writeFile(autoFile(), done);

		await setGoal(fake, fakeCtx, 'set-goal GOAL.md');

		expect(fakeCtx.notifications.at(-1)?.message).toContain('is done — resolve it first');
		// The refusal leaves the backlog content untouched (the file itself may
		// have been migrated to the SQLite form on open).
		expect(renderFile()).toBe(Backlog.parse(done).render());
	});

	test('targets the active loop’s backlog', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });
		await fake.commands.get('ralph')!.handler('start', fakeCtx.ctx);

		await fake.commands.get('ralph')!.handler('set-goal GOAL.md', fakeCtx.ctx);

		const backlog = readBacklog();
		expect(backlog.goal()?.body).toBe('Port the complete app\n\nPort the app from the source to the target.\n\n- Criterion one holds.\n- Criterion two holds.');
		expect(fakeCtx.notifications.at(-1)?.message).toContain('The active task loop is unaffected.');
	});

	test('refuses a missing goal file', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);

		await setGoal(fake, fakeCtx, 'set-goal MISSING.md');

		expect(fakeCtx.notifications.at(-1)?.message).toContain('Could not read MISSING.md');
		expect(readBacklog().goal()).toBeUndefined();
	});

	test('refuses a goal file without a title line', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await writeFile(join(dir, 'EMPTY.md'), '\n   \n');

		await setGoal(fake, fakeCtx, 'set-goal EMPTY.md');

		expect(fakeCtx.notifications.at(-1)?.message).toContain('No goal in EMPTY.md');
	});

	test('refuses a non-ralph backlog target', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await writeFile(autoFile(), '# not ralph\n');

		await setGoal(fake, fakeCtx, 'set-goal GOAL.md');

		expect(fakeCtx.notifications.at(-1)?.message).toContain('is not a ralph-format backlog');
	});

	test('creates the backlog when missing', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await rm(autoFile(), { force: true });

		await setGoal(fake, fakeCtx, 'set-goal GOAL.md');

		expect(existsSync(autoFile())).toBe(true);
		const backlog = readBacklog();
		expect(backlog.goal()?.status).toBe('open');
		expect(backlog.goal()?.body).toBe('Port the complete app\n\nPort the app from the source to the target.\n\n- Criterion one holds.\n- Criterion two holds.');
		expect(fakeCtx.notifications.at(-1)?.message).toContain('Set the goal in');
	});

	test('refuses paths outside the project', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);

		await setGoal(fake, fakeCtx, `set-goal ${join(dir, 'GOAL.md')}`);
		expect(fakeCtx.notifications.at(-1)?.message).toContain('relative file inside the project');

		fakeCtx.notifications.length = 0;
		await fake.commands.get('ralph')!.handler('set-goal GOAL.md --todo /etc/passwd', fakeCtx.ctx);
		expect(fakeCtx.notifications.at(-1)?.message).toBe('Usage: /ralph set-goal <goal-file>');
	});

	test('shows usage without a goal file', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);

		await setGoal(fake, fakeCtx, 'set-goal');

		expect(fakeCtx.notifications.at(-1)?.message).toBe('Usage: /ralph set-goal <goal-file>');
	});

	test('waits for the agent to be idle', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		fakeCtx.idle.value = false;

		await setGoal(fake, fakeCtx, 'set-goal GOAL.md');

		expect(fakeCtx.notifications.at(-1)?.message).toBe('Wait for the current agent run to finish before setting the goal');
		expect(readBacklog().goal()).toBeUndefined();
	});
});

// ---------------------------------------------------------------------------
// Cycle compaction and completion summaries
// ---------------------------------------------------------------------------

const RALPH_V2_TASK_ONE_DONE_LOGGED = `# ralph v2

T 1 - "Task one"
D 1
L 1 1 2026-09-04
  Implemented task one; changed a.ts; bun test passed.

T 2 - "Task two"

T 3 - "Task three"
`;

const RALPH_V2_TASKS_ONE_TWO_DONE_LOGGED = `# ralph v2

T 1 - "Task one"
D 1
L 1 1 2026-09-04
  Implemented task one; changed a.ts; bun test passed.

T 2 - "Task two"
D 2
L 2 2 2026-09-05
  Implemented task two; changed b.ts; bun test passed.

T 3 - "Task three"
`;

const RALPH_V2_TASK_TWO_CHECKPOINTED = `# ralph v2

T 1 - "Task one"

T 2 - "Task two"
C 2 1
  Half done; next step: finish the tests.

T 3 - "Task three"
`;

describe('ralph-loop extension (cycle compaction and completion summaries)', () => {
	beforeEach(async () => {
		await writeFile(autoFile(), RALPH_V1);
		// Compaction mode defaults to on; state it explicitly for clarity.
		await writeFile(
			join(dir, '.pi', 'ralph-loop.json'),
			`${JSON.stringify({ contextThresholds: {}, dndMode: false, maxIterations: 10, compactionMode: true }, null, '\t')}\n`
		);
	});

	test('start: does not compact the first iteration', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await startLoop(fake, fakeCtx);
		await flush();
		expect(fakeCtx.compactCalls).toHaveLength(0);
	});

	test('start: no summary for tasks completed before the loop started', async () => {
		await writeFile(autoFile(), RALPH_V2_TASK_ONE_DONE_LOGGED);
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await startLoop(fake, fakeCtx);

		// The summary is scoped to the current loop: nothing has happened yet,
		// so pre-existing completions stay out.
		expect(fake.customMessages).toHaveLength(0);
		expect(fake.userMessages).toHaveLength(1);
	});

	test('start: no summary when nothing is completed yet', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await startLoop(fake, fakeCtx);
		expect(fake.customMessages).toHaveLength(0);
		expect(fake.userMessages).toHaveLength(1);
	});

	test('cycle: compacts the finished iteration and starts the fresh iteration only after compaction', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		// Hold the compaction pending so the deferral is observable.
		fakeCtx.compactAutoSettle.value = false;
		// The session branch ends with the recording prompt (the last user
		// message) — the anchor the retained tail should start at.
		fakeCtx.branchEntries.push(
			{ type: 'message', id: 'entry-work', message: { role: 'assistant', content: [{ type: 'text', text: 'work' }] } },
			{ type: 'message', id: 'entry-recording-prompt', message: { role: 'user', content: 'record progress' } }
		);
		await startLoop(fake, fakeCtx);

		// The model completes task one (with a completion log entry) and settles.
		await writeFile(autoFile(), RALPH_V2_TASK_ONE_DONE_LOGGED);
		fakeCtx.usagePercent.value = 10;
		await fake.fire('agent_settled', fakeCtx.ctx);
		// The recording turn settles: the fresh iteration is prepared.
		await fake.fire('agent_settled', fakeCtx.ctx);
		await flush();

		// The cycle requested exactly one compaction…
		expect(fakeCtx.compactCalls).toHaveLength(1);
		// …and the fresh iteration has NOT started yet (nothing was sent).
		expect(fake.customMessages.map(m => m.message.customType)).toEqual(['ralph-loop-recording']);
		expect(fake.userMessages).toHaveLength(2); // start prompt + recording prompt

		// pi runs the compaction: the extension supplies the result (no LLM call),
		// anchored at the recording prompt.
		const result = (await fake.fire('session_before_compact', fakeCtx.ctx, {
			preparation: { firstKeptEntryId: 'entry-fallback', tokensBefore: 123 }
		})) as {
			compaction: { summary: string; firstKeptEntryId: string; tokensBefore: number; details: { source: string } };
		};
		expect(result.compaction.firstKeptEntryId).toBe('entry-recording-prompt');
		expect(result.compaction.tokensBefore).toBe(123);
		expect(result.compaction.details.source).toBe('ralph-loop');
		expect(result.compaction.summary).toContain('Completed in this loop:');
		// Titles only: the completion log entry stays in the backlog, not the summary.
		expect(result.compaction.summary).toContain('1. Task one');
		expect(result.compaction.summary).not.toContain('Implemented task one; changed a.ts; bun test passed.');

		// After the compaction settles: summary → boundary → prompt, in order
		// (the summary lands before the cut, so the model context drops it).
		settleCompaction(fakeCtx);
		await flush();
		const boundary = fake.customMessages.find((m) => m.message.customType === 'ralph-loop-context-boundary');
		const summary = fake.customMessages.find((m) => m.message.customType === 'ralph-loop-completion-summary');
		expect(boundary).toBeDefined();
		expect(summary).toBeDefined();
		expect(fake.customMessages.indexOf(summary!)).toBeLessThan(fake.customMessages.indexOf(boundary!));
		expect(fake.userMessages).toHaveLength(3);
	});

	test('cycle: a compaction gate failure still starts the fresh iteration', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		fakeCtx.compactAutoSettle.value = false;
		await startLoop(fake, fakeCtx);

		await writeFile(autoFile(), RALPH_V2_TASK_ONE_DONE_LOGGED);
		fakeCtx.usagePercent.value = 10;
		await fake.fire('agent_settled', fakeCtx.ctx);
		await fake.fire('agent_settled', fakeCtx.ctx);
		await flush();
		expect(fakeCtx.compactCalls).toHaveLength(1);

		// The iteration is smaller than compaction.keepRecentTokens: pi refuses
		// to prepare a compaction. The cycle must not stall.
		settleCompaction(fakeCtx, 'Nothing to compact (session too small)');
		await flush();
		expect(fake.customMessages.some((m) => m.message.customType === 'ralph-loop-context-boundary')).toBe(true);
		expect(fake.customMessages.some((m) => m.message.customType === 'ralph-loop-completion-summary')).toBe(true);
		expect(fake.userMessages).toHaveLength(3);

		// The gate is reported once, where the user actually notices it…
		const gateNotes = () => fakeCtx.notifications.filter((n) => n.message.includes('keepRecentTokens'));
		expect(gateNotes()).toHaveLength(1);
		expect(gateNotes()[0]!.type).toBe('warning');

		// …and not repeated by later gated cycles in the same loop.
		fakeCtx.usagePercent.value = 90;
		await fake.fire('agent_settled', fakeCtx.ctx);
		await fake.fire('agent_settled', fakeCtx.ctx);
		await flush();
		expect(fakeCtx.compactCalls).toHaveLength(2);
		settleCompaction(fakeCtx, 'Nothing to compact (session too small)');
		await flush();
		expect(gateNotes()).toHaveLength(1);
		expect(fake.userMessages).toHaveLength(5);

		// The failed compaction must not leave the pending ralph result set: a
		// later, unrelated compaction (e.g. the user's /compact) gets pi's
		// default behaviour.
		expect(
			await fake.fire('session_before_compact', fakeCtx.ctx, {
				preparation: { firstKeptEntryId: 'entry-fallback', tokensBefore: 1 }
			})
		).toBeUndefined();
	});

	test('cycle: an aborted compaction does not start a new turn', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		fakeCtx.compactAutoSettle.value = false;
		await startLoop(fake, fakeCtx);

		await writeFile(autoFile(), RALPH_V2_TASK_ONE_DONE_LOGGED);
		fakeCtx.usagePercent.value = 10;
		await fake.fire('agent_settled', fakeCtx.ctx);
		await fake.fire('agent_settled', fakeCtx.ctx);
		await flush();
		expect(fakeCtx.compactCalls).toHaveLength(1);

		settleCompaction(fakeCtx, 'Compaction cancelled');
		await flush();
		// No fresh iteration was started…
		expect(fake.customMessages.map(m => m.message.customType)).toEqual(['ralph-loop-recording']);
		expect(fake.userMessages).toHaveLength(2);
		// …and the user was told why.
		expect(fakeCtx.notifications.some((n) => n.message.includes('aborted'))).toBe(true);
	});

	test('cycle: no completed tasks yet → the compaction carries a fallback summary', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		fakeCtx.compactAutoSettle.value = false;
		await startLoop(fake, fakeCtx);

		// A context-limit cycle with nothing completed yet.
		fakeCtx.usagePercent.value = 90;
		await fake.fire('agent_settled', fakeCtx.ctx);
		await fake.fire('agent_settled', fakeCtx.ctx);
		await flush();
		expect(fakeCtx.compactCalls).toHaveLength(1);

		const result = (await fake.fire('session_before_compact', fakeCtx.ctx, {
			preparation: { firstKeptEntryId: 'entry-fallback', tokensBefore: 1 }
		})) as { compaction: { summary: string } };
		expect(result.compaction.summary).toContain('No tasks have been completed or checkpointed in this loop yet');

		settleCompaction(fakeCtx);
		await flush();
		// No completion summary message (nothing completed), but the boundary
		// and the fresh iteration prompt were sent.
		expect(fake.customMessages.map(m => m.message.customType)).toEqual([
			'ralph-loop-recording', 'ralph-loop-context-boundary', 'ralph-loop-instruction'
		]);
		expect(fake.userMessages).toHaveLength(3);
	});

	test('session_before_compact: user-initiated compaction is untouched (no pending cycle)', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await startLoop(fake, fakeCtx);
		expect(
			await fake.fire('session_before_compact', fakeCtx.ctx, {
				preparation: { firstKeptEntryId: 'entry-fallback', tokensBefore: 1 }
			})
		).toBeUndefined();
	});

	test('context: drops pre-boundary messages so the model sees only the current iteration', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await startLoop(fake, fakeCtx);

		const toolDeclaration = { name: 'ralph_todo', description: 'test', parameters: {} };
		const context = (await fake.fire('context', fakeCtx.ctx, {
			messages: [
				{ role: 'system', content: '', sections: { preamble: 'You are...' }, toolsAdded: [toolDeclaration] },
				{ role: 'assistant', content: [{ type: 'text', text: 'old iteration work' }] },
				{ role: 'custom', customType: 'ralph-loop-context-boundary', content: 'boundary', display: false },
				{ role: 'toolResult', toolCallId: 'c1', content: [{ type: 'text', text: 'current iteration work' }] }
			]
		})) as unknown as { messages: Array<{ role: string; toolsAdded?: unknown[] }> };
		// The pre-boundary conversation is dropped…
		expect(context.messages).toHaveLength(2);
		expect(context.messages[1].role).toBe('toolResult');
		// …but the system message carrying the transcript tool declaration
		// survives the cut: since pi 0.86 the provider rebuilds the request's
		// tool list by replaying toolsAdded/toolsRemoved on system messages, so
		// dropping it leaves the fresh iteration with no tools at all.
		expect(context.messages[0].role).toBe('system');
		expect(context.messages[0].toolsAdded).toEqual([toolDeclaration]);
	});

	test('start: no keepRecentTokens warning at loop start', async () => {
		// The gate is reported where it actually bites (a refused cycle
		// compaction), not speculatively at loop start — even with the
		// (too high for small iterations) default value.
		await writeFile(join(dir, '.pi', 'settings.json'), `${JSON.stringify({ compaction: { keepRecentTokens: 20000 } })}\n`);
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await startLoop(fake, fakeCtx);
		expect(fakeCtx.notifications.some((n) => n.message.includes('keepRecentTokens'))).toBe(false);
	});

	test('cycle: compaction mode disabled skips the compaction and sends the fresh iteration directly', async () => {
		await writeFile(
			join(dir, '.pi', 'ralph-loop.json'),
			`${JSON.stringify({ contextThresholds: {}, dndMode: false, maxIterations: 10, compactionMode: false }, null, '\t')}\n`
		);
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await startLoop(fake, fakeCtx);

		await writeFile(autoFile(), RALPH_V2_TASK_ONE_DONE_LOGGED);
		fakeCtx.usagePercent.value = 10;
		await fake.fire('agent_settled', fakeCtx.ctx);
		await fake.fire('agent_settled', fakeCtx.ctx);
		await flush();

		// No compaction was requested…
		expect(fakeCtx.compactCalls).toHaveLength(0);
		// …and the summary, boundary, and prompt were sent directly.
		const boundary = fake.customMessages.find((m) => m.message.customType === 'ralph-loop-context-boundary');
		const summary = fake.customMessages.find((m) => m.message.customType === 'ralph-loop-completion-summary');
		expect(boundary).toBeDefined();
		expect(summary).toBeDefined();
		expect(fake.userMessages).toHaveLength(3);
		// The keepRecentTokens warning is only relevant with compaction mode on.
		expect(fakeCtx.notifications.some((n) => n.message.includes('keepRecentTokens'))).toBe(false);
	});

	test('status bar: shows the compaction modifier while the mode is on', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });
		expect(statusLine(fakeCtx.widgets)).toContain('Ralph: off (compaction)');
		await fake.commands.get('ralph')!.handler('start', fakeCtx.ctx);
		expect(statusLine(fakeCtx.widgets)).toContain('Ralph: on (compaction)');
	});

	test('cycle: the completion summary lands before the boundary so the model context drops it', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await startLoop(fake, fakeCtx);

		// The model completes task one (with a completion log entry) and settles.
		await writeFile(autoFile(), RALPH_V2_TASK_ONE_DONE_LOGGED);
		fakeCtx.usagePercent.value = 10;
		await fake.fire('agent_settled', fakeCtx.ctx);
		// The recording turn settles: the compaction auto-settles and the fresh
		// iteration starts.
		await fake.fire('agent_settled', fakeCtx.ctx);
		await flush();

		const boundary = fake.customMessages.find((m) => m.message.customType === 'ralph-loop-context-boundary');
		const summary = fake.customMessages.find((m) => m.message.customType === 'ralph-loop-completion-summary');
		expect(boundary).toBeDefined();
		expect(summary).toBeDefined();
		expect(fake.customMessages.indexOf(summary!)).toBeLessThan(fake.customMessages.indexOf(boundary!));
		expect(summary?.message.content).toContain('1. Task one');
		expect(summary?.message.content).not.toContain('Implemented task one; changed a.ts; bun test passed.');
	});

	test('cycle: completed tasks without a log entry are listed by title only', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await startLoop(fake, fakeCtx);

		await writeFile(autoFile(), RALPH_V2_TASK_ONE_DONE);
		fakeCtx.usagePercent.value = 10;
		await fake.fire('agent_settled', fakeCtx.ctx);
		await fake.fire('agent_settled', fakeCtx.ctx);
		await flush();

		const summary = fake.customMessages.find((m) => m.message.customType === 'ralph-loop-completion-summary');
		expect(summary?.message.content).toContain('1. Task one');
		expect(summary?.message.content).not.toContain('no completion log entry');
	});

	test('cycle: completions from earlier iterations stay in later summaries', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await startLoop(fake, fakeCtx);

		// First cycle: task one completes.
		await writeFile(autoFile(), RALPH_V2_TASK_ONE_DONE_LOGGED);
		fakeCtx.usagePercent.value = 10;
		await fake.fire('agent_settled', fakeCtx.ctx);
		await fake.fire('agent_settled', fakeCtx.ctx);
		await flush();

		// Second cycle: task two completes on top of task one.
		await writeFile(autoFile(), RALPH_V2_TASKS_ONE_TWO_DONE_LOGGED);
		fakeCtx.usagePercent.value = 10;
		await fake.fire('agent_settled', fakeCtx.ctx);
		await fake.fire('agent_settled', fakeCtx.ctx);
		await flush();

		// The summary is loop-scoped, not iteration-scoped: it still carries the
		// earlier iteration's completion, not just the last one.
		const summaries = fake.customMessages.filter((m) => m.message.customType === 'ralph-loop-completion-summary');
		const summary = summaries.at(-1)?.message.content ?? '';
		expect(summary).toContain('1. Task one');
		expect(summary).toContain('2. Task two');
	});

	test('cycle: tasks completed before the loop started stay out of the summary', async () => {
		await writeFile(autoFile(), RALPH_V2_TASK_ONE_DONE_LOGGED);
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await startLoop(fake, fakeCtx);

		await writeFile(autoFile(), RALPH_V2_TASKS_ONE_TWO_DONE_LOGGED);
		fakeCtx.usagePercent.value = 10;
		await fake.fire('agent_settled', fakeCtx.ctx);
		await fake.fire('agent_settled', fakeCtx.ctx);
		await flush();

		const summary = fake.customMessages.find((m) => m.message.customType === 'ralph-loop-completion-summary');
		expect(summary?.message.content).toContain('2. Task two');
		expect(summary?.message.content).not.toContain('Task one');
	});

	test('cycle: checkpoints made in this loop are listed in the summary', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await startLoop(fake, fakeCtx);

		// A context-limit cycle with no completion but a fresh checkpoint.
		await writeFile(autoFile(), RALPH_V2_TASK_TWO_CHECKPOINTED);
		fakeCtx.usagePercent.value = 90;
		await fake.fire('agent_settled', fakeCtx.ctx);
		await fake.fire('agent_settled', fakeCtx.ctx);
		await flush();

		const summary = fake.customMessages.find((m) => m.message.customType === 'ralph-loop-completion-summary');
		expect(summary?.message.content).toContain('Checkpoints in this loop:');
		expect(summary?.message.content).toContain('2. Task two: checkpoint (iteration 1): Half done; next step: finish the tests.');
	});

	test('cycle: checkpoints on done tasks stay out of the summary (the completion log supersedes them)', async () => {
		const doneTaskCheckpointed = `# ralph v2

T 1 - "Task one"
C 1 1
  Stale checkpoint recorded before the task was completed.
D 1
L 1 1 2026-09-04
  Implemented task one; changed a.ts; bun test passed.

T 2 - "Task two"
C 2 1
  Half done; next step: finish the tests.

T 3 - "Task three"
`;
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await startLoop(fake, fakeCtx);

		await writeFile(autoFile(), doneTaskCheckpointed);
		fakeCtx.usagePercent.value = 90;
		await fake.fire('agent_settled', fakeCtx.ctx);
		await fake.fire('agent_settled', fakeCtx.ctx);
		await flush();

		const summary = fake.customMessages.find((m) => m.message.customType === 'ralph-loop-completion-summary');
		expect(summary?.message.content).toContain('Checkpoints in this loop:');
		expect(summary?.message.content).toContain('2. Task two: checkpoint (iteration 1): Half done; next step: finish the tests.');
		expect(summary?.message.content).not.toContain('Stale checkpoint');
	});

	test('cycle: an over-cap open checkpoint is injected truncated with the full-note pointer', async () => {
		const longNote = `Half done. ${'detail '.repeat(90)}tail-marker`;
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await startLoop(fake, fakeCtx);

		await writeFile(
			autoFile(),
			`# ralph v2

T 1 - "Task one"

T 2 - "Task two"
C 2 1
  ${longNote}

T 3 - "Task three"
`
		);
		fakeCtx.usagePercent.value = 90;
		await fake.fire('agent_settled', fakeCtx.ctx);
		await fake.fire('agent_settled', fakeCtx.ctx);
		await flush();

		const summary = fake.customMessages.find((m) => m.message.customType === 'ralph-loop-completion-summary');
		expect(summary?.message.content).toContain('… (full note via ralph_todo)');
		expect(summary?.message.content).not.toContain('tail-marker');
	});
});

describe('ralph-loop extension (lazy tool activation)', () => {
	const RALPH_TOOLS = ['ralph_todo', 'ralph_goal', 'ralph_request_decision', 'ralph_resolve_decision'];

	beforeEach(async () => {
		await writeFile(autoFile(), RALPH_V1);
	});

	test('only the goal tool is available for proposals before a loop starts', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);

		await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });

		expect(fake.activeTools).toEqual(['read', 'bash', 'edit', 'write', 'ralph_goal']);
	});

	test('ralph tools are enabled while the loop runs and stay enabled after stop', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await startLoop(fake, fakeCtx);

		for (const name of RALPH_TOOLS) expect(fake.activeTools).toContain(name);

		// Loop stop keeps the tools in context (removing them would break the
		// cached prompt prefix); a fresh session start disables them again.
		await fake.commands.get('ralph')!.handler('stop', fakeCtx.ctx);
		for (const name of RALPH_TOOLS) expect(fake.activeTools).toContain(name);

		const fake2 = createFakePi();
		extension(fake2.pi as never);
		const fakeCtx2 = createFakeCtx(dir);
		await fake2.fire('session_start', fakeCtx2.ctx, { reason: 'startup' });
		expect(fake2.activeTools).toEqual(['read', 'bash', 'edit', 'write', 'ralph_goal']);
	});

	test('ralph tools carry no prompt metadata (cache-safe deferred loading)', () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		for (const name of RALPH_TOOLS) {
			const tool = fake.tools.get(name) as { promptSnippet?: string; promptGuidelines?: string[] };
			expect(tool.promptSnippet).toBeUndefined();
			expect(tool.promptGuidelines).toBeUndefined();
		}
	});

	test('tool descriptions point at the bundled reference doc', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const todo = fake.tools.get('ralph_todo') as { description: string };
		const goal = fake.tools.get('ralph_goal') as { description: string };
		const refPath = join(import.meta.dirname, 'docs', 'ralph-backlog.md');
		expect(todo.description).toContain(refPath);
		expect(goal.description).toContain(refPath);
		const text = await readFile(refPath, 'utf8');
		expect(text).toContain('start a loop with `/ralph start`');
		expect(text).toContain('## ralph_goal actions');
	});
});

describe('ralph-loop extension (auto mode)', () => {
	const writeAutoConfig = (extra: Record<string, unknown> = {}) =>
		writeFile(
			join(dir, '.pi', 'ralph-loop.json'),
			`${JSON.stringify(
				{ contextThresholds: {}, dndMode: false, maxIterations: 10, compactionMode: true, autoMode: 'on', ...extra },
				null,
				'\t'
			)}\n`
		);

	const autoTool = (fake: ReturnType<typeof createFakePi>) => {
		const tool = fake.tools.get('ralph_todo') as {
			execute: (
				id: string,
				params: Record<string, unknown>,
				signal: unknown,
				onUpdate: unknown,
				ctx: unknown
			) => Promise<{ content: Array<{ type: string; text: string }> }>;
		};
		// The auto loop's backlog is the per-session ralph file, which the tool
		// targets by default when no loop is active.
		return tool;
	};

	const stateEntries = (fake: ReturnType<typeof createFakePi>) =>
		fake.entries.filter((entry) => entry.customType === 'ralph-loop-state');

	beforeEach(async () => {
		// The auto loop starts from an empty session file (the project backlog
		// no longer exists); drop the outer fixture.
		await rm(autoFile(), { force: true });
	});

	test('status bar shows the armed auto mode when enabled and no loop is active', async () => {
		await writeAutoConfig();
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);

		await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });

		// The idle state word is "auto" (armed, not running), not "off" — and
		// distinct from "on", which means a loop is actually running.
		expect(statusLine(fakeCtx.widgets)).toContain('Ralph: auto');
		expect(statusLine(fakeCtx.widgets)).toContain('(compaction)');
		// The context percentage is shown while idle too: auto mode cycles on
		// the context budget, so the headroom matters before a start.
		expect(statusLine(fakeCtx.widgets)).toContain('context: █░░░░░░░░░ 10% / 50%');
		expect(statusLine(fakeCtx.widgets, 25)).toContain('context: █░░░░░ 10% / 50%');
		const colored = statusLine(fakeCtx.widgets, 80, {
			...fakeTheme,
			fg: (color, text) => `\x1b[${color === 'dim' ? 90 : 36}m${text}\x1b[39m`
		});
		expect(colored).toContain('░\x1b[39m \x1b[90m10% / 50%\x1b[39m');
	});

	test('a stopped goal loop shows the auto setting instead of the stale goal marker', async () => {
		await writeAutoConfig();
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await writeFile(
			autoFile(),
			`# ralph v2

G "Rewrite the app" open
GB
  - Port the routes.
`
		);
		await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });
		await fake.commands.get('ralph')!.handler('start --goal', fakeCtx.ctx);
		expect(statusLine(fakeCtx.widgets)).toContain('Ralph (goal): on');

		// Stopping the goal loop with auto mode on: the bar shows the setting
		// (armed at the context budget), not the stale goal marker.
		await fake.commands.get('ralph')!.handler('stop', fakeCtx.ctx);
		const status = statusLine(fakeCtx.widgets);
		expect(status).toContain('Ralph: auto');
		expect(status).not.toContain('Ralph (goal)');
		expect(status).toContain('context: █░░░░░░░░░ 10% / 50%');

		// /ralph status says so too.
		await fake.commands.get('ralph')!.handler('status', fakeCtx.ctx);
		expect(fakeCtx.notifications.at(-1)?.message).toContain('Ralph goal loop is stopped · auto mode: on');
	});

	test('auto mode pre-activates the auto tool set (ralph_todo, ralph_cycle, decision tools) at session start so arming is cache-neutral', async () => {
		await writeAutoConfig();
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);

		await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });

		// The auto tool set (backlog + cycle + decision tools) is in context
		// before the loop arms, alongside the always-available goal tool.
		expect(fake.activeTools).toContain('ralph_todo');
		expect(fake.activeTools).toContain('ralph_cycle');
		expect(fake.activeTools).toContain('ralph_request_decision');
		expect(fake.activeTools).toContain('ralph_resolve_decision');
		expect(fake.activeTools).toContain('ralph_goal');

		// Arming the loop at the context budget must not change the tool set —
		// a changed tool set changes the rendered prompt and invalidates the
		// provider's prefix cache at the largest context of the session.
		const before = [...fake.activeTools];
		fakeCtx.usagePercent.value = 55;
		await fake.fire('message_update', fakeCtx.ctx);
		await flush(); // the arm is async (file I/O)
		expect(statusLine(fakeCtx.widgets)).toContain('finishing');
		expect(fake.activeTools).toEqual(before);
	});

	test('switching auto mode on mid-session pre-activates the auto tool set so later arming is cache-neutral', async () => {
		// The SettingsList theme needs pi's interactive theme initialized.
		initTheme();
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);

		await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });
		// Auto mode is off by default: the auto tools stay out of context.
		expect(fake.activeTools).not.toContain('ralph_todo');
		expect(fake.activeTools).not.toContain('ralph_cycle');

		// Flip auto mode on in the config UI (select the item, Enter cycles off→on).
		const created: unknown[] = [];
		fakeCtx.customControl.factoryHook = (component) => created.push(component);
		await fake.commands.get('ralph')!.handler('config', fakeCtx.ctx);
		await new Promise((resolve) => setTimeout(resolve, 50));
		fakeCtx.customControl.factoryHook = undefined;
		// Auto mode is the first Loop setting after Save to.
		const view = created[0] as { handleInput: (data: string) => void };
		expect(view).toBeDefined();
		view.handleInput('\x1b[B');
		view.handleInput('\r');

		// The tool set changes at the switch — not at the later arming at the
		// context budget (which would invalidate the prefix cache at the
		// session's largest context; a command-handler activation is not
		// eligible for pi's deferred tool loading, which only applies to
		// additive changes recorded on a tool result).
		expect(fake.activeTools).toContain('ralph_todo');
		expect(fake.activeTools).toContain('ralph_cycle');
		expect(fake.activeTools).toContain('ralph_goal');
	});

	test('auto mode is off by default: a plain start is the task loop', async () => {
		// The task loop runs on the session file: seed it with tasks.
		await writeFile(autoFile(), RALPH_V1);
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);

		await startLoop(fake, fakeCtx);

		expect(fake.userMessages[0]!.text).toContain('Run the Ralph loop');
		expect(fake.activeTools).toContain('ralph_todo');
		expect(fake.activeTools).toContain('ralph_goal');
		expect(statusLine(fakeCtx.widgets)).toContain('Ralph: on');
	});

	test('auto mode start creates the per-session auto file with a session category and sends the auto prompt', async () => {
		await writeAutoConfig();
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);

		await startLoop(fake, fakeCtx);

		const prompt = fake.userMessages[0]!.text;
		expect(prompt).toContain('Run the Ralph auto loop');
		expect(prompt).toContain('Work across all lists.');
		expect(prompt).toContain('General');
		// The auto prompt instructs the model to use the decision tool.
		expect(prompt).toContain('ralph_request_decision');
		// The state file is created with the auto-created session category.
		expect(readBacklog().createdLists()).toEqual(['General']);
		// Status bar: the auto label and the session category.
		const status = statusLine(fakeCtx.widgets);
		expect(status).toContain('Ralph (auto): on');
		expect(status).toContain('category: General');
		// Goal mutations still require goal mode.
		expect(fake.activeTools).toContain('ralph_todo');
		expect(fake.activeTools).toContain('ralph_cycle');
		expect(fake.activeTools).toContain('ralph_request_decision');
		expect(fake.activeTools).toContain('ralph_resolve_decision');
		expect(fake.activeTools).toContain('ralph_goal');
	});

	test('auto mode start reuses the per-session auto file and continues the same category on restart', async () => {
		await writeAutoConfig();
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);

		await startLoop(fake, fakeCtx);
		await fake.commands.get('ralph')!.handler('stop', fakeCtx.ctx);
		await startLoop(fake, fakeCtx);

		// The restart continues the session's category: one list, no suffixed twin.
		expect(readBacklog().createdLists()).toEqual(['General']);
		expect(fake.userMessages.at(-1)!.text).toContain('your category "General"');
	});

	test('auto mode start names the session category after the named session', async () => {
		await writeAutoConfig();
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		fakeCtx.ctx.sessionManager.getSessionName = () => 'Fix login flow';

		await startLoop(fake, fakeCtx);

		// The category carries the session name verbatim (spaced list names are
		// quoted in the ralph format).
		expect(readBacklog().createdLists()).toEqual(['Fix login flow']);
		expect(fake.userMessages[0]!.text).toContain('your category "Fix login flow"');
		expect(statusLine(fakeCtx.widgets)).toContain('category: Fix login flow');
	});

	test('auto mode refuses a custom category', async () => {
		await writeAutoConfig();
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });
		const ralph = fake.commands.get('ralph')!;

		// --todo no longer exists: it is a usage error.
		await ralph.handler('start --todo OTHER.ralph', fakeCtx.ctx);
		expect(fakeCtx.notifications.at(-1)?.message).toContain('Usage: /ralph start');
		await ralph.handler('start --category Email', fakeCtx.ctx);
		expect(fakeCtx.notifications.at(-1)?.message).toContain('Auto mode manages its own session category');
		// No loop started, no state file created; the bar still shows the auto mode.
		expect(statusLine(fakeCtx.widgets)).toContain('Ralph: auto');
		let missing = false;
		try {
			await readFile(autoFile(), 'utf8');
		} catch {
			missing = true;
		}
		expect(missing).toBe(true);
	});

	test('auto mode context-limit cycle: finish-up prompt, then a fresh iteration', async () => {
		await writeAutoConfig();
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);

		await startLoop(fake, fakeCtx);

		// The iteration settles with context usage at/above the 50% threshold.
		fakeCtx.usagePercent.value = 55;
		await fake.fire('agent_settled', fakeCtx.ctx);

		// The loop queues the finish-up turn and says so in the status bar.
		expect(statusLine(fakeCtx.widgets)).toContain('finishing');
		const prompt = fake.userMessages.at(-1)!.text;
		expect(prompt).toContain('Finish up now');
		expect(prompt).toContain('ralph_todo');
		expect(prompt).toContain('action "add"');
		expect(prompt).toContain('General');

		// The finish-up turn settles; the fresh iteration starts from the backlog.
		await fake.fire('agent_settled', fakeCtx.ctx);
		await flush();

		let status = statusLine(fakeCtx.widgets);
		expect(status).toContain('Ralph (auto): starting');
		expect(status).toContain('iteration 2/10');

		fakeCtx.usagePercent.value = 10;
		await fake.fire('message_update', fakeCtx.ctx);
		status = statusLine(fakeCtx.widgets);
		expect(status).toContain('Ralph (auto): on');
		// A context boundary was recorded and the fresh auto iteration prompt sent.
		expect(fake.customMessages.some((m) => m.message.customType === 'ralph-loop-context-boundary')).toBe(true);
		expect(fake.userMessages.at(-1)?.text).toContain('Run the Ralph auto loop');
		expect(fake.userMessages).toHaveLength(3);
		expect(stateEntries(fake).at(-1)!.data).toMatchObject({ mode: 'auto', iteration: 2 });
		// The auto iteration commits every completed task locally (never pushes).
		expect(fake.userMessages.at(-1)?.text).toContain('Commit the completed task locally');
		expect(fake.userMessages.at(-1)?.text).toContain('Do not push');
	});

	test('auto mode finish-up allows a bad state and records findings, with no goal layer', async () => {
		await writeAutoConfig();
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);

		await startLoop(fake, fakeCtx);

		// Iteration 1 finishes up at the budget: a bad state is OK.
		fakeCtx.usagePercent.value = 55;
		await fake.fire('agent_settled', fakeCtx.ctx);
		let finish = fake.userMessages.at(-1)!.text;
		expect(finish).toContain('Leave unfinished tasks open');
		expect(finish).not.toContain('project documentation');
		// The auto loop has no goal layer.
		expect(finish).not.toContain('ralph_goal');

		// Fresh prompts do not require project documentation for checkpoint handoffs.
		await fake.fire('agent_settled', fakeCtx.ctx);
		await flush();
		fakeCtx.usagePercent.value = 10;
		await fake.fire('message_update', fakeCtx.ctx);
		const fresh = fake.userMessages.at(-1)!.text;
		expect(fresh).not.toContain('ralph_goal');
		expect(fresh).not.toContain('project documentation');
		expect(fresh).not.toContain('Findings: ');
		// The auto iteration commits every completed task locally (never pushes).
		expect(fresh).toContain('Commit the completed task locally');
		expect(fresh).toContain('Do not push');

		// Iteration 2 finishes up at the budget: the handoff still records
		// findings and has no goal layer.
		fakeCtx.usagePercent.value = 55;
		await fake.fire('agent_settled', fakeCtx.ctx);
		finish = fake.userMessages.at(-1)!.text;
		expect(finish).not.toContain('ralph_goal');
		expect(finish).toContain('Leave unfinished tasks open');
	});

	test('auto mode finish-up todos are picked up by the fresh iteration', async () => {
		await writeAutoConfig();
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);

		await startLoop(fake, fakeCtx);
		fakeCtx.usagePercent.value = 55;
		await fake.fire('agent_settled', fakeCtx.ctx);

		// The model records the remaining work for the next iteration.
		const tool = autoTool(fake);
		await tool.execute('t', { action: 'add', title: 'Finish the parser', body: '- see src/parser.ts' }, undefined, undefined, fakeCtx.ctx);
		await tool.execute('t', { action: 'add', title: 'Add tests' }, undefined, undefined, fakeCtx.ctx);

		// The finish-up turn settles: the fresh iteration continues from the backlog.
		await fake.fire('agent_settled', fakeCtx.ctx);
		await flush();
		fakeCtx.usagePercent.value = 10;
		await fake.fire('message_update', fakeCtx.ctx);
		expect(fake.userMessages.at(-1)?.text).toContain('Run the Ralph auto loop');

		// The fresh iteration sees the recorded todos in the session category.
		const next = await tool.execute('t', { action: 'next' }, undefined, undefined, fakeCtx.ctx);
		expect(next.content[0]!.text).toContain('Finish the parser');
	});

	test('auto loop: checkpoint records in-task progress without ending the iteration', async () => {
		await writeAutoConfig();
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await startLoop(fake, fakeCtx);

		const tool = autoTool(fake);
		await tool.execute('t', { action: 'add', title: 'Big task' }, undefined, undefined, fakeCtx.ctx);
		const result = await tool.execute('t', { action: 'checkpoint', task: '1', note: 'Parser done; next: the renderer.' }, undefined, undefined, fakeCtx.ctx);
		expect(result.content[0]!.text).toContain('Checkpoint recorded for task 1');
		// The auto loop keeps working: no stop instruction, no cycle.
		expect(result.content[0]!.text).toContain('Continue working');
		expect(result.content[0]!.text).not.toContain('Stop working now');

		// The checkpoint is in the file, iteration-stamped, and shows in next.
		const file = readBacklog();
		expect(file.listTasks()[0]?.checkpoint).toBe('Parser done; next: the renderer.');
		expect(file.listTasks()[0]?.checkpointIteration).toBe(1);
		const next = await tool.execute('t', { action: 'next' }, undefined, undefined, fakeCtx.ctx);
		expect(next.content[0]!.text).toContain('Checkpoint (iteration 1):');

		// Completing the task clears the checkpoint.
		await tool.execute('t', { action: 'complete', task: '1', note: 'done' }, undefined, undefined, fakeCtx.ctx);
		expect(readBacklog().listTasks()[0]?.checkpoint).toBeNull();
	});

	test('auto loop finish-up (checkpoint handoff) checkpoints the in-progress task; the fresh iteration is pointed at it', async () => {
		await writeAutoConfig();
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await startLoop(fake, fakeCtx);

		// The loop state carries the checkpoint handoff flag.
		expect(stateEntries(fake).at(-1)!.data).toMatchObject({ enabled: true, mode: 'auto', checkpointHandoff: true });

		// The finish-up records the in-progress task in its checkpoint, not a body rewrite.
		fakeCtx.usagePercent.value = 55;
		await fake.fire('agent_settled', fakeCtx.ctx);
		const finish = fake.userMessages.at(-1)!.text;
		expect(finish).toContain('action "checkpoint"');
		expect(finish).toContain('exact next step');
		expect(finish).toContain('verified path:symbol findings and unresolved questions');
		expect(finish).not.toContain('so its body is self-contained');

		// The fresh iteration's context note points at the checkpoint.
		await fake.fire('agent_settled', fakeCtx.ctx);
		await flush();
		fakeCtx.usagePercent.value = 10;
		await fake.fire('message_update', fakeCtx.ctx);
		const fresh = fake.userMessages.at(-1)!.text;
		expect(fresh).toContain("Resume from saved progress.");
	});

	test('restored auto loop without the checkpoint handoff keeps the body-rewrite finish-up', async () => {
		await writeAutoConfig();
		await writeFile(autoFile(), RALPH_V1);
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		// A loop state persisted before the checkpoint handoff existed: no
		// checkpointHandoff field.
		fakeCtx.branchEntries.push({
			type: 'custom',
			customType: 'ralph-loop-state',
			data: {
				enabled: true,
				mode: 'auto',
				todoPath: autoFile(),
				loopStart: { ralph: true, completed: 0, openIds: [1, 2, 3], doneIds: [] },
				baseline: { ralph: true, completed: 0, openIds: [1, 2, 3], doneIds: [] },
				baselineTime: Date.now(),
				iteration: 2,
				taskIteration: 1,
				maxIterations: 10,
				contextThreshold: 0.5,
				dndMode: false,
				cycleQueued: false,
				cycleCheckpointing: false,
				stopRequested: false,
				paused: false,
				blocked: false,
				category: 'General'
			}
		});
		await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });
		expect(statusLine(fakeCtx.widgets)).toContain('Ralph (auto)');

		// Over budget: the finish-up still rewrites the in-progress task's body.
		fakeCtx.usagePercent.value = 55;
		await fake.fire('agent_settled', fakeCtx.ctx);
		const finish = fake.userMessages.at(-1)!.text;
		expect(finish).toContain('so its body is self-contained');
		expect(finish).not.toContain('action "checkpoint"');

		// The fresh iteration's context note does not point at a checkpoint.
		await fake.fire('agent_settled', fakeCtx.ctx);
		await flush();
		fakeCtx.usagePercent.value = 10;
		await fake.fire('message_update', fakeCtx.ctx);
		const fresh = fake.userMessages.at(-1)!.text;
		expect(fresh).not.toContain("the in-progress task's checkpoint carries");
	});

	test('ralph_todo add records a todo in the session category; complete marks it done with a log entry', async () => {
		await writeAutoConfig();
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await startLoop(fake, fakeCtx);

		const tool = autoTool(fake);
		const added = await tool.execute('t', { action: 'add', title: 'Continue the rewrite', body: '- finish the parser' }, undefined, undefined, fakeCtx.ctx);
		expect(added.content[0]!.text).toContain('Added task 1');
		let file = readBacklog();
		expect(file.listTasks().map((t) => t.title)).toContain('Continue the rewrite');

		const next = await tool.execute('t', { action: 'next' }, undefined, undefined, fakeCtx.ctx);
		expect(next.content[0]!.text).toContain('Continue the rewrite');

		const done = await tool.execute('t', { action: 'complete', task: '1', note: 'rewrote the parser' }, undefined, undefined, fakeCtx.ctx);
		expect(done.content[0]!.text).toContain('Marked task 1');
		file = readBacklog();
		expect(file.listTasks()[0]?.done).toBe(true);
		expect(file.listLogEntriesForTask(1).map((e) => e.note)).toEqual(['rewrote the parser']);
	});

	test('ralph_todo add with a category creates it and records there; the default stays the session category', async () => {
		await writeAutoConfig();
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await startLoop(fake, fakeCtx);

		const tool = autoTool(fake);
		const added = await tool.execute('t', { action: 'add', title: 'Research the API', category: 'Research' }, undefined, undefined, fakeCtx.ctx);
		expect(added.content[0]!.text).toContain('Added task 1');
		expect(added.content[0]!.text).toContain('category "Research"');

		const defaultAdded = await tool.execute('t', { action: 'add', title: 'Session todo' }, undefined, undefined, fakeCtx.ctx);
		expect(defaultAdded.content[0]!.text).toContain('Added task 2');
		expect(defaultAdded.content[0]!.text).toContain('category "General"');

		const file = readBacklog();
		expect(file.listTasks()[0]?.category).toBe('Research');
		expect(file.listTasks()[1]?.category).toBe('General');
		// next works through both categories (one global numbering).
		const next = await tool.execute('t', { action: 'next' }, undefined, undefined, fakeCtx.ctx);
		expect(next.content[0]!.text).toContain('Research the API');
	});

	test('ralph_todo update changes a todo title and body instead of adding a duplicate', async () => {
		await writeAutoConfig();
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await startLoop(fake, fakeCtx);

		const tool = autoTool(fake);
		await tool.execute('t', { action: 'add', title: 'Continue the rewrite', body: '- finish the parser' }, undefined, undefined, fakeCtx.ctx);

		const updated = await tool.execute(
			't',
			{ action: 'update', task: '1', title: 'Finish the parser rewrite', body: '- finish the parser\n- add tests' },
			undefined,
			undefined,
			fakeCtx.ctx
		);
		expect(updated.content[0]!.text).toContain('Updated task 1 "Finish the parser rewrite"');
		let file = readBacklog();
		expect(file.listTasks().map((t) => t.title)).toContain('Finish the parser rewrite');
		expect(file.listTasks()[0]?.body).toContain('- add tests');
		// The old title is gone: no duplicate was created.
		expect(file.listTasks().map((t) => t.title)).not.toContain('Continue the rewrite');

		// body alone replaces the body; an empty body clears it.
		await tool.execute('t', { action: 'update', task: '1', body: '' }, undefined, undefined, fakeCtx.ctx);
		file = readBacklog();
		expect(file.listTasks()[0]?.body).toBeNull();

		// Validation: task number and at least one field are required.
		await expect(tool.execute('t', { action: 'update', title: 'x' }, undefined, undefined, fakeCtx.ctx)).rejects.toThrow(
			/update requires the task number/
		);
		await expect(tool.execute('t', { action: 'update', task: '1' }, undefined, undefined, fakeCtx.ctx)).rejects.toThrow(
			/update requires a title, body, and\/or category/
		);
	});

	test('ralph_todo mutations on the session backlog work without a loop when auto mode is off (no arming)', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });
		await writeFile(autoFile(), '# ralph v2\n\n');

		const tool = autoTool(fake);
		const added = await tool.execute('t', { action: 'add', title: 'x' }, undefined, undefined, fakeCtx.ctx);
		expect(added.content[0]!.text).toContain('Added task 1');
		const done = await tool.execute('t', { action: 'complete', task: '1', note: 'ok' }, undefined, undefined, fakeCtx.ctx);
		expect(done.content[0]!.text).toContain('Marked task 1');
		const updated = await tool.execute('t', { action: 'update', task: '1', title: 'y' }, undefined, undefined, fakeCtx.ctx);
		expect(updated.content[0]!.text).toContain('Updated task 1');
		// Auto mode is off: no loop was started by the mutations.
		expect(stateEntries(fake).length).toBe(0);
		const next = await tool.execute('t', { action: 'next' }, undefined, undefined, fakeCtx.ctx);
		expect(next.content[0]!.text).toContain('No open work tasks remain');
		const list = await tool.execute('t', { action: 'list' }, undefined, undefined, fakeCtx.ctx);
		expect(list.content[0]!.text).toContain('0 open');
	});

	test('ralph_todo add starts the auto loop when auto mode is on and no loop is active', async () => {
		await writeAutoConfig();
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });
		expect(statusLine(fakeCtx.widgets)).toContain('Ralph: auto');

		const tool = autoTool(fake);
		const added = await tool.execute('t', { action: 'add', title: 'First step', body: '- do it' }, undefined, undefined, fakeCtx.ctx);
		expect(added.content[0]!.text).toContain('Added task 1');
		expect(added.content[0]!.text).toContain('The Ralph auto loop was started');

		// The loop is active now: state persisted, status bar switched to on.
		expect(stateEntries(fake).at(-1)!.data).toMatchObject({ enabled: true, mode: 'auto', iteration: 1 });
		expect(statusLine(fakeCtx.widgets)).toContain('Ralph (auto): on');
		expect(statusLine(fakeCtx.widgets)).toContain('iteration 1/10');

		// The todo landed in the auto-created session category of the auto backlog.
		expect(readBacklog().listTasks().map((t) => t.title)).toContain('First step');

		// next/complete now work scoped to the session category.
		const next = await tool.execute('t', { action: 'next' }, undefined, undefined, fakeCtx.ctx);
		expect(next.content[0]!.text).toContain('First step');
		const done = await tool.execute('t', { action: 'complete', task: '1', note: 'done' }, undefined, undefined, fakeCtx.ctx);
		expect(done.content[0]!.text).toContain('Marked task 1');
	});

	test('concurrent ralph_todo adds arm the auto loop once and both todos survive (no torn file)', async () => {
		await writeAutoConfig();
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });

		const tool = autoTool(fake);
		const [first, second] = await Promise.all([
			tool.execute('t1', { action: 'add', title: 'First step' }, undefined, undefined, fakeCtx.ctx),
			tool.execute('t2', { action: 'add', title: 'Second step' }, undefined, undefined, fakeCtx.ctx)
		]);
		// Both sibling calls succeed against one armed loop (the armAutoLoop
		// promise cache), and the per-file lock serializes their
		// load → mutate → write cycles: no lost todo, no torn file. Which
		// sibling gets task number 1 is a race (the first to reach the file
		// lock wins); exactly one reports the arming.
		const results = [first.content[0]!.text, second.content[0]!.text];
		expect(results.join('\n')).toContain('Added task 1');
		expect(results.join('\n')).toContain('Added task 2');
		expect(results.filter((text) => text.includes('The Ralph auto loop was started'))).toHaveLength(1);
		const armed = stateEntries(fake).filter((entry) => (entry.data as { enabled?: boolean }).enabled === true);
		expect(armed).toHaveLength(1);

		// The file still opens and both todos are in the session category.
		expect(() => readBacklog()).not.toThrow();
		const list = await tool.execute('t', { action: 'list' }, undefined, undefined, fakeCtx.ctx);
		expect(list.content[0]!.text).toContain('2 open');
	});

	test('ralph_todo add re-arms the auto loop after an explicit stop', async () => {
		await writeAutoConfig();
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await startLoop(fake, fakeCtx);
		await fake.commands.get('ralph')!.handler('stop', fakeCtx.ctx);
		expect(statusLine(fakeCtx.widgets)).toContain('Ralph: auto');

		// A new explicit request supersedes the stop: auto mode is still "on",
		// so the todo is recorded and the auto loop starts again.
		const tool = autoTool(fake);
		const added = await tool.execute('t', { action: 'add', title: 'x' }, undefined, undefined, fakeCtx.ctx);
		expect(added.content[0]!.text).toContain('Added task');
		expect(added.content[0]!.text).toContain('The Ralph auto loop was started');
		expect(stateEntries(fake).at(-1)!.data).toMatchObject({ enabled: true, mode: 'auto' });
	});

	test('auto mode does not cycle on task completion', async () => {
		await writeAutoConfig();
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await startLoop(fake, fakeCtx);

		const tool = autoTool(fake);
		await tool.execute('t', { action: 'add', title: 'Small step' }, undefined, undefined, fakeCtx.ctx);
		await tool.execute('t', { action: 'complete', task: '1', note: 'done' }, undefined, undefined, fakeCtx.ctx);

		// The iteration settles with low context usage: no cycle, no fresh
		// prompt. Completing the last open work task also sends no continue
		// nudge: there is no work left to start.
		fakeCtx.usagePercent.value = 10;
		await fake.fire('agent_settled', fakeCtx.ctx);
		await flush();

		expect(fake.userMessages).toHaveLength(1);
		const status = statusLine(fakeCtx.widgets);
		expect(status).toContain('Ralph (auto): on');
		expect(status).toContain('iteration 1/10');
	});

	test('auto mode status bar shows the task count live after tool mutations and after a settle', async () => {
		await writeAutoConfig();
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await startLoop(fake, fakeCtx);

		// Mutations refresh the footer live — no settle in between.
		const tool = autoTool(fake);
		await tool.execute('t', { action: 'add', title: 'First step' }, undefined, undefined, fakeCtx.ctx);
		expect(statusLine(fakeCtx.widgets)).toContain('task: 1/1 (iteration 1)');
		await tool.execute('t', { action: 'add', title: 'Second step' }, undefined, undefined, fakeCtx.ctx);
		expect(statusLine(fakeCtx.widgets)).toContain('task: 1/2 (iteration 1)');
		await tool.execute('t', { action: 'complete', task: '1', note: 'done' }, undefined, undefined, fakeCtx.ctx);
		expect(statusLine(fakeCtx.widgets)).toContain('task: 2/2 (iteration 1)');

		fakeCtx.usagePercent.value = 10;
		await fake.fire('agent_settled', fakeCtx.ctx);
		await flush();

		// Task 1 done, task 2 open: the first open task is #2 -> 2/2.
		expect(statusLine(fakeCtx.widgets)).toContain('task: 2/2 (iteration 1)');
	});

	test('auto mode starts the next task after a completion under budget (no cycle)', async () => {
		await writeAutoConfig();
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await startLoop(fake, fakeCtx);

		const tool = autoTool(fake);
		await tool.execute('t', { action: 'add', title: 'First step' }, undefined, undefined, fakeCtx.ctx);
		await tool.execute('t', { action: 'add', title: 'Second step' }, undefined, undefined, fakeCtx.ctx);
		await tool.execute('t', { action: 'complete', task: '1', note: 'done' }, undefined, undefined, fakeCtx.ctx);

		// The iteration settles under budget: no cycle (still iteration 1),
		// but the loop must not idle — it nudges the model to the next open task
		// instead of waiting for the user to type "continue".
		fakeCtx.usagePercent.value = 10;
		await fake.fire('agent_settled', fakeCtx.ctx);
		await flush();

		expect(fake.userMessages).toHaveLength(2);
		expect(fake.userMessages[1]!.text).toContain('Continue the loop: start the next open task now.');
		const status = statusLine(fakeCtx.widgets);
		expect(status).toContain('Ralph (auto): on');
		expect(status).toContain('iteration 1/10');
	});

	test('auto mode does not nudge after an errored run: the loop pauses instead of spinning', async () => {
		await writeAutoConfig();
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await startLoop(fake, fakeCtx);

		const tool = autoTool(fake);
		await tool.execute('t', { action: 'add', title: 'First step' }, undefined, undefined, fakeCtx.ctx);
		await tool.execute('t', { action: 'add', title: 'Second step' }, undefined, undefined, fakeCtx.ctx);
		await tool.execute('t', { action: 'complete', task: '1', note: 'done' }, undefined, undefined, fakeCtx.ctx);

		// The run ends with a provider error ("503 no available server"): a
		// settle must not re-inject the continue nudge — every nudge would
		// start another run into the same error, so the loop spins (session
		// 01a21370 spun like that, nudge after errored turn, until Escape).
		// Pause instead: the user inspects and resumes with a message.
		fakeCtx.usagePercent.value = 10;
		await fake.fire('agent_start', fakeCtx.ctx);
		await fake.fire('message_end', fakeCtx.ctx, { message: { role: 'assistant', stopReason: 'error' } });
		await fake.fire('agent_settled', fakeCtx.ctx);
		await flush();

		expect(fake.userMessages).toHaveLength(1);
		expect(statusLine(fakeCtx.widgets)).toContain('paused');
		const stateEntry = [...fake.entries].reverse().find((entry) => entry.customType === 'ralph-loop-state');
		expect((stateEntry?.data as { paused?: boolean })?.paused).toBe(true);

		// A settle can never arrive while paused, but a second errored run
		// after a resume must not nudge either — it re-pauses.
		fake.userMessages.length = 0;
		await fake.fire('input', fakeCtx.ctx, { text: 'retry', source: 'user' } as never);
		await fake.fire('agent_start', fakeCtx.ctx);
		await fake.fire('message_end', fakeCtx.ctx, { message: { role: 'assistant', stopReason: 'error' } });
		await fake.fire('agent_settled', fakeCtx.ctx);
		await flush();
		expect(statusLine(fakeCtx.widgets)).toContain('paused');
	});

	test('auto mode nudge does not fire over budget: the context-limit cycle wins', async () => {
		await writeAutoConfig();
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await startLoop(fake, fakeCtx);

		const tool = autoTool(fake);
		await tool.execute('t', { action: 'add', title: 'First step' }, undefined, undefined, fakeCtx.ctx);
		await tool.execute('t', { action: 'add', title: 'Second step' }, undefined, undefined, fakeCtx.ctx);
		await tool.execute('t', { action: 'complete', task: '1', note: 'done' }, undefined, undefined, fakeCtx.ctx);

		// Settling over budget queues the finish-up cycle, not a nudge.
		fakeCtx.usagePercent.value = 55;
		await fake.fire('agent_settled', fakeCtx.ctx);
		await flush();

		const last = fake.userMessages.at(-1)!.text;
		expect(last).toContain('Finish up now');
		expect(statusLine(fakeCtx.widgets)).toContain('finishing');
	});

	test('ralph_todo next skips Findings reference entries; Goal: titles are ordinary work', async () => {
		await writeAutoConfig();
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await startLoop(fake, fakeCtx);

		const tool = autoTool(fake);
		await tool.execute(
			't',
			{ action: 'add', title: 'Findings: dioxus tasks are polled from the GTK event loop' },
			undefined,
			undefined,
			fakeCtx.ctx
		);
		await tool.execute('t', { action: 'add', title: 'Goal: working desktop app with verified analysis' }, undefined, undefined, fakeCtx.ctx);
		await tool.execute('t', { action: 'add', title: 'Fix the parser' }, undefined, undefined, fakeCtx.ctx);

		// next skips the Findings entry; a "Goal: " title is ordinary work
		// (the auto loop has no goal layer).
		const next = await tool.execute('t', { action: 'next' }, undefined, undefined, fakeCtx.ctx);
		expect(next.content[0]!.text).toContain('Goal: working desktop app with verified analysis');

		// After the work tasks are done, next reports no open work tasks and
		// names the remaining reference entries.
		await tool.execute('t', { action: 'complete', task: '2', note: 'done' }, undefined, undefined, fakeCtx.ctx);
		await tool.execute('t', { action: 'complete', task: '3', note: 'fixed' }, undefined, undefined, fakeCtx.ctx);
		const empty = await tool.execute('t', { action: 'next' }, undefined, undefined, fakeCtx.ctx);
		expect(empty.content[0]!.text).toContain('No open work tasks remain');
		expect(empty.content[0]!.text).toContain('Findings: dioxus tasks are polled from the GTK event loop');
		expect(empty.content[0]!.text).not.toContain('Goal: working desktop app');
	});

	test('auto mode nudge does not fire when only reference entries remain open', async () => {
		await writeAutoConfig();
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await startLoop(fake, fakeCtx);

		const tool = autoTool(fake);
		await tool.execute('t', { action: 'add', title: 'Findings: the parser is the bottleneck' }, undefined, undefined, fakeCtx.ctx);
		await tool.execute('t', { action: 'add', title: 'Fix the parser' }, undefined, undefined, fakeCtx.ctx);
		await tool.execute('t', { action: 'complete', task: '2', note: 'fixed' }, undefined, undefined, fakeCtx.ctx);

		// The work queue is empty (only the Findings entry stays open): no nudge.
		fakeCtx.usagePercent.value = 10;
		await fake.fire('agent_settled', fakeCtx.ctx);
		await flush();

		expect(fake.userMessages).toHaveLength(1);
	});

	test('auto mode iterates over all lists: next returns tasks from other lists too', async () => {
		await writeAutoConfig();
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);

		// An existing auto backlog with a todo from another list (e.g. added by the user).
		await writeFile(
			autoFile(),
			'# ralph v2\n\nM list "Old"\n\nT 1 Old "Old todo"\n\n'
		);
		await startLoop(fake, fakeCtx);

		const tool = autoTool(fake);
		const next = await tool.execute('t', { action: 'next' }, undefined, undefined, fakeCtx.ctx);
		expect(next.content[0]!.text).toContain('Old todo');
		expect(next.content[0]!.text).toContain('list: Old');
	});

	test('auto mode stops at the maximum iterations', async () => {
		await writeAutoConfig({ maxIterations: 1 });
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);

		await startLoop(fake, fakeCtx);
		expect(statusLine(fakeCtx.widgets)).toContain('iteration 1/1');

		fakeCtx.usagePercent.value = 55;
		await fake.fire('agent_settled', fakeCtx.ctx);
		await fake.fire('agent_settled', fakeCtx.ctx);
		await flush();

		// The loop stopped; the bar falls back to the armed auto mode word.
		expect(statusLine(fakeCtx.widgets)).toContain('Ralph: auto');
		expect(fakeCtx.notifications.some((n) => n.message.includes('maximum of 1 iterations'))).toBe(true);
	});

	test('auto mode mid-turn: crossing the threshold during streaming steers the finish-up into the running turn', async () => {
		await writeAutoConfig();
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);

		await startLoop(fake, fakeCtx);

		fakeCtx.usagePercent.value = 55;
		await fake.fire('message_update', fakeCtx.ctx);

		const last = fake.userMessages.at(-1)!;
		expect(last.text).toContain('Finish up now');
		expect(last.options).toEqual({ triggerTurn: true, deliverAs: 'steer' });
		expect(statusLine(fakeCtx.widgets)).toContain('finishing');

		// Further streaming updates do not queue a second cycle.
		const queued = fake.userMessages.length;
		await fake.fire('message_update', fakeCtx.ctx);
		expect(fake.userMessages.length).toBe(queued);
	});

	test('auto mode state survives a session reload', async () => {
		await writeAutoConfig();
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await startLoop(fake, fakeCtx);

		const entry = stateEntries(fake).at(-1)!;
		expect(entry.data.mode).toBe('auto');

		// Reload the session: the auto loop stays active on an empty backlog.
		const reloaded = createFakePi();
		extension(reloaded.pi as never);
		const reloadedCtx = createFakeCtx(dir);
		reloadedCtx.ctx.sessionManager.getBranch = () => [entry];
		await reloaded.fire('session_start', reloadedCtx.ctx, { reason: 'startup' });
		await reloaded.commands.get('ralph')!.handler('status', reloadedCtx.ctx);
		expect(reloadedCtx.notifications.at(-1)?.message).toContain('Ralph auto loop is active');
	});

	test('the config UI offers the auto mode toggle', async () => {
		// The SettingsList theme needs pi's interactive theme initialized.
		initTheme();
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });

		const created: unknown[] = [];
		fakeCtx.customControl.factoryHook = (component) => created.push(component);
		await fake.commands.get('ralph')!.handler('config', fakeCtx.ctx);
		await new Promise((resolve) => setTimeout(resolve, 50));
		fakeCtx.customControl.factoryHook = undefined;

		const rendered = (created[0] as { render: (width: number) => string[] }).render(200).join('\n');
		expect(rendered).toContain('Auto mode');
		// The default auto mode is "off" (the legacy boolean setting is gone).
		expect(rendered).toContain('off');
	});

	test('auto mode "on" does not start the loop at session start under the context budget', async () => {
		await writeAutoConfig({ autoMode: 'on' });
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);

		await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });

		// The loop only starts via /ralph start: no prompt sent, no state file.
		expect(fake.userMessages).toHaveLength(0);
		expect(statusLine(fakeCtx.widgets)).toContain('Ralph: auto');
		let missing = false;
		try {
			await readFile(autoFile(), 'utf8');
		} catch {
			missing = true;
		}
		expect(missing).toBe(true);
	});

	test('auto mode "on" intercepts a session that starts over its context budget', async () => {
		await writeAutoConfig();
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		fakeCtx.usagePercent.value = 55;

		await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });

		// The loop is armed and the finish-up (todo recording) turn is queued.
		expect(statusLine(fakeCtx.widgets)).toContain('Ralph (auto): finishing');
		expect(fake.userMessages).toHaveLength(1);
		expect(fake.userMessages.at(-1)!.text).toContain('Finish up now');
		expect(fake.userMessages.at(-1)!.text).toContain('action "add"');
		expect(readBacklog().createdLists()).toEqual(['General']);

		// The finish-up turn settles; the fresh iteration continues from the backlog.
		await fake.fire('agent_settled', fakeCtx.ctx);
		await flush();
		fakeCtx.usagePercent.value = 10;
		await fake.fire('message_update', fakeCtx.ctx);
		expect(statusLine(fakeCtx.widgets)).toContain('Ralph (auto): on');
		expect(fake.userMessages.at(-1)?.text).toContain('Run the Ralph auto loop');
	});

	test('auto mode "on" intercepts a plain session when it crosses the budget mid-session', async () => {
		await writeAutoConfig();
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });

		// The session runs on (no loop) and settles over the 50% budget.
		fakeCtx.usagePercent.value = 55;
		await fake.fire('agent_settled', fakeCtx.ctx);

		expect(statusLine(fakeCtx.widgets)).toContain('Ralph (auto): finishing');
		expect(fake.userMessages.at(-1)!.text).toContain('Finish up now');
		expect(fake.userMessages.at(-1)!.text).toContain('action "add"');

		// The finish-up turn settles; the fresh iteration continues from the backlog.
		await fake.fire('agent_settled', fakeCtx.ctx);
		await flush();
		fakeCtx.usagePercent.value = 10;
		await fake.fire('message_update', fakeCtx.ctx);
		expect(statusLine(fakeCtx.widgets)).toContain('Ralph (auto): on');
		expect(fake.userMessages.at(-1)?.text).toContain('Run the Ralph auto loop');
	});

	test('auto mode "on" mid-turn: crossing the budget in a plain session steers the finish-up', async () => {
		await writeAutoConfig();
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });

		fakeCtx.usagePercent.value = 55;
		await fake.fire('message_update', fakeCtx.ctx);
		await flush(); // the arm is async (file I/O)

		const last = fake.userMessages.at(-1)!;
		expect(last.text).toContain('Finish up now');
		expect(last.options).toEqual({ triggerTurn: true, deliverAs: 'steer' });
		expect(statusLine(fakeCtx.widgets)).toContain('finishing');

		// Further streaming updates do not arm a second loop or queue a second cycle.
		await fake.fire('message_update', fakeCtx.ctx);
		await flush();
		// One auto file for the session, and only one session category in it
		// (a second armed loop would have created another).
		const files = await readdir(join(agentDir, 'ralph'));
		expect(files).toEqual(['test-session.db']);
		expect(readBacklog().createdLists()).toEqual(['General']);
		expect(statusLine(fakeCtx.widgets)).toContain('iteration 1/10');
	});

	test('auto mode "on": stopping the loop suspends the context-budget intercept for the session', async () => {
		await writeAutoConfig();
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await startLoop(fake, fakeCtx);

		await fake.commands.get('ralph')!.handler('stop', fakeCtx.ctx);
		fakeCtx.usagePercent.value = 55;
		await fake.fire('agent_settled', fakeCtx.ctx);
		await flush();

		// No re-arm: the explicit stop wins over the auto mode.
		expect(statusLine(fakeCtx.widgets)).toContain('Ralph: auto');
		expect(fake.userMessages).toHaveLength(1);
	});

	test('auto mode "on": stop --force turns the persisted auto mode off', async () => {
		await writeAutoConfig();
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await startLoop(fake, fakeCtx);

		await fake.commands.get('ralph')!.handler('stop --force', fakeCtx.ctx);
		expect(statusLine(fakeCtx.widgets)).toContain('Ralph: off');
		expect(fakeCtx.notifications.at(-1)?.message).toBe('Ralph loop stopped (forced); auto mode is now off');

		// Only the specific setting is persisted, not a session snapshot.
		const configEntry = fake.entries.filter((entry) => entry.customType === 'ralph-loop-config').at(-1);
		expect(configEntry?.data).toEqual({ usesScopedSettings: true });
		const store = JSON.parse(await readFile(join(agentDir, 'ralph', 'config.json'), 'utf8'));
		expect(store.overrides.dirs[dir].default).toEqual({ autoMode: 'off' });

		// And the intercept stays off even above the budget.
		fakeCtx.usagePercent.value = 55;
		await fake.fire('agent_settled', fakeCtx.ctx);
		await flush();
		expect(fake.userMessages).toHaveLength(1);
	});

	test('legacy auto mode values migrate: "auto" and true behave as "on"', async () => {
		for (const legacy of ['auto', true]) {
			await writeAutoConfig({ autoMode: legacy });
			const fake = createFakePi();
			extension(fake.pi as never);
			const fakeCtx = createFakeCtx(dir);
			fakeCtx.usagePercent.value = 55;

			await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });

			// The legacy value arms the intercept, like "on".
			expect(statusLine(fakeCtx.widgets)).toContain('Ralph (auto): finishing');
			expect(fake.userMessages.at(-1)!.text).toContain('Finish up now');
		}
	});

	type GoalTool = {
		execute: (
			id: string,
			params: Record<string, unknown>,
			signal: unknown,
			onUpdate: unknown,
			ctx: unknown
		) => Promise<{ content: Array<{ type: string; text: string }>; terminate?: boolean }>;
	};

	const goalTool = (fake: ReturnType<typeof createFakePi>) => fake.tools.get('ralph_goal') as GoalTool;

	test('ralph_goal checkpoint is refused in the auto loop (the auto loop has no goal layer)', async () => {
		await writeAutoConfig();
		await writeFile(
			autoFile(),
			'# ralph v2\n\nG "Working desktop app" open\nGB\n  - verified analysis\n'
		);
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await startLoop(fake, fakeCtx);

		await expect(
			goalTool(fake).execute('t', { action: 'checkpoint', note: 'x' }, undefined, undefined, fakeCtx.ctx)
		).rejects.toThrow(/active goal loop/);
	});

	test('auto iteration prompt carries no goal section (the auto loop has no goal layer)', async () => {
		await writeAutoConfig();
		await writeFile(
			autoFile(),
			'# ralph v2\n\nG "Working desktop app" open\nGB\n  - verified analysis\n\nT 1 - "A task."\n'
		);
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await startLoop(fake, fakeCtx);

		const prompt = fake.userMessages[0]!.text;
		expect(prompt).toContain('Run the Ralph auto loop');
		expect(prompt).not.toContain('Big picture');
		expect(prompt).not.toContain('ralph_goal');
	});
});

describe('ralph-loop extension (cycleOn policy and merged tool decisions)', () => {
	const RALPH_SINGLE = `# ralph v2

T 1 - "Only task"
`;

	const GOAL_PLANNING_WITH_LIST = `# ralph v2

G "Rewrite the app" open
GB
  - Port the routes.

M list "Plan"
`;

	type Tool = {
		execute: (
			id: string,
			params: Record<string, unknown>,
			signal: unknown,
			onUpdate: unknown,
			ctx: unknown
		) => Promise<{ content: Array<{ type: string; text: string }>; terminate?: boolean }>;
	};

	const writeConfig = (extra: Record<string, unknown> = {}) =>
		writeFile(
			join(dir, '.pi', 'ralph-loop.json'),
			`${JSON.stringify({ contextThresholds: {}, dndMode: false, maxIterations: 10, ...extra }, null, '\t')}\n`
		);

	/** The per-mode cycle policy with one value for all modes. */
	const allCycle = (policy: 'task' | 'budget') => ({ tasks: policy, goal: policy, auto: policy });

	const writeAutoConfig = (extra: Record<string, unknown> = {}) => writeConfig({ autoMode: 'on', ...extra });

	const todoTool = (fake: ReturnType<typeof createFakePi>) => fake.tools.get('ralph_todo') as Tool;

	// The auto loop's backlog is the per-session ralph file, which the tool
	// targets by default when no loop is active.
	const autoTool = (fake: ReturnType<typeof createFakePi>) => todoTool(fake);

	const stateEntries = (fake: ReturnType<typeof createFakePi>) =>
		fake.entries.filter((entry) => entry.customType === 'ralph-loop-state');

	beforeEach(async () => {
		await writeFile(autoFile(), RALPH_V1);
	});

	test('cycleOn is captured into the loop state at start (built-in per-mode default when unset)', async () => {
		// Unset: the task loop captures "task"…
		{
			const fake = createFakePi();
			extension(fake.pi as never);
			const fakeCtx = createFakeCtx(dir);
			await writeFile(autoFile(), RALPH_V1);
			await startLoop(fake, fakeCtx);
			expect((stateEntries(fake).at(-1)!.data as { cycleOn: string }).cycleOn).toBe('task');
		}
		// …an explicit config value wins for the task loop…
		{
			await writeConfig({ cycleOn: allCycle('budget') });
			const fake = createFakePi();
			extension(fake.pi as never);
			const fakeCtx = createFakeCtx(dir);
			await writeFile(autoFile(), RALPH_V1);
			await startLoop(fake, fakeCtx);
			expect((stateEntries(fake).at(-1)!.data as { cycleOn: string }).cycleOn).toBe('budget');
		}
		// …and the auto loop defaults to "budget".
		{
			await writeAutoConfig();
			const fake = createFakePi();
			extension(fake.pi as never);
			const fakeCtx = createFakeCtx(dir);
			await writeFile(autoFile(), RALPH_V1);
			await startLoop(fake, fakeCtx);
			expect((stateEntries(fake).at(-1)!.data as { cycleOn: string }).cycleOn).toBe('budget');
		}
	});

	test('per-mode cycle policies are captured into the loop state at start', async () => {
		const perMode = { tasks: 'budget', goal: 'budget', auto: 'task' };
		// Task loop: its own configured value (budget, against the built-in task).
		{
			await writeConfig({ cycleOn: perMode });
			const fake = createFakePi();
			extension(fake.pi as never);
			const fakeCtx = createFakeCtx(dir);
			await writeFile(autoFile(), RALPH_V1);
			await startLoop(fake, fakeCtx);
			expect((stateEntries(fake).at(-1)!.data as { cycleOn: string }).cycleOn).toBe('budget');
		}
		// Goal loop: its own configured value (budget, against the built-in task).
		{
			await writeConfig({ cycleOn: perMode });
			const fake = createFakePi();
			extension(fake.pi as never);
			const fakeCtx = createFakeCtx(dir);
			await writeFile(autoFile(), GOAL_PLANNING_WITH_LIST);
			await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });
			await fake.commands.get('ralph')!.handler('start --goal', fakeCtx.ctx);
			expect((stateEntries(fake).at(-1)!.data as { cycleOn: string }).cycleOn).toBe('budget');
		}
		// Auto loop: its own configured value (task, against the built-in budget).
		{
			await writeAutoConfig({ cycleOn: perMode });
			const fake = createFakePi();
			extension(fake.pi as never);
			const fakeCtx = createFakeCtx(dir);
			await writeFile(autoFile(), RALPH_V1);
			await startLoop(fake, fakeCtx);
			expect((stateEntries(fake).at(-1)!.data as { cycleOn: string }).cycleOn).toBe('task');
		}
	});

	test('the legacy single cycle policy migrates to the per-mode form', async () => {
		// "task" → all modes…
		{
			await writeConfig({ cycleOn: 'task' });
			const fake = createFakePi();
			extension(fake.pi as never);
			const fakeCtx = createFakeCtx(dir);
			await writeFile(autoFile(), RALPH_V1);
			await startLoop(fake, fakeCtx);
			expect((stateEntries(fake).at(-1)!.data as { cycleOn: string }).cycleOn).toBe('task');
		}
		// …"budget" → all modes…
		{
			await writeAutoConfig({ cycleOn: 'budget' });
			const fake = createFakePi();
			extension(fake.pi as never);
			const fakeCtx = createFakeCtx(dir);
			await writeFile(autoFile(), RALPH_V1);
			await startLoop(fake, fakeCtx);
			expect((stateEntries(fake).at(-1)!.data as { cycleOn: string }).cycleOn).toBe('budget');
		}
		// …"default" → the built-ins (task loop: task).
		{
			await writeConfig({ cycleOn: 'default' });
			const fake = createFakePi();
			extension(fake.pi as never);
			const fakeCtx = createFakeCtx(dir);
			await writeFile(autoFile(), RALPH_V1);
			await startLoop(fake, fakeCtx);
			expect((stateEntries(fake).at(-1)!.data as { cycleOn: string }).cycleOn).toBe('task');
		}
	});

	test('a saved config with the old rotateOn key migrates to cycleOn', async () => {
		// The per-mode object form under the old key is used as-is…
		{
			await writeConfig({ rotateOn: { tasks: 'budget', goal: 'task', auto: 'budget' } });
			const fake = createFakePi();
			extension(fake.pi as never);
			const fakeCtx = createFakeCtx(dir);
			await writeFile(autoFile(), RALPH_V1);
			await startLoop(fake, fakeCtx);
			expect((stateEntries(fake).at(-1)!.data as { cycleOn: string }).cycleOn).toBe('budget');
		}
		// …and the legacy string form under the old key resolves per mode.
		{
			await writeConfig({ rotateOn: 'budget' });
			const fake = createFakePi();
			extension(fake.pi as never);
			const fakeCtx = createFakeCtx(dir);
			await writeFile(autoFile(), RALPH_V1);
			await startLoop(fake, fakeCtx);
			expect((stateEntries(fake).at(-1)!.data as { cycleOn: string }).cycleOn).toBe('budget');
		}
	});

	test('task loop under cycleOn "budget": completing a task does not cycle; the nudge starts the next task', async () => {
		await writeConfig({ cycleOn: allCycle('budget') });
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await startLoop(fake, fakeCtx);

		const tool = todoTool(fake);
		const done = await tool.execute('t', { action: 'complete', task: '1', note: 'done' }, undefined, undefined, fakeCtx.ctx);
		// Budget policy: the completion is progress, not a boundary.
		expect(done.content[0]!.text).toContain('Continue with the next open task.');
		expect(done.content[0]!.text).not.toContain('Stop working now');

		fakeCtx.usagePercent.value = 10;
		await fake.fire('agent_settled', fakeCtx.ctx);
		await flush();

		// No cycle: the same iteration continues…
		expect(statusLine(fakeCtx.widgets)).toContain('Ralph: on');
		expect(statusLine(fakeCtx.widgets)).toContain('iteration 1/10');
		// …and the budget nudge keeps the loop moving to the next open task.
		expect(fake.userMessages.at(-1)!.text).toContain('Continue the loop: start the next open task now.');
	});

	test('task loop under cycleOn "budget": an exhausted backlog still stops the loop at settle', async () => {
		await writeFile(autoFile(), RALPH_SINGLE);
		await writeConfig({ cycleOn: allCycle('budget') });
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await startLoop(fake, fakeCtx);

		const tool = todoTool(fake);
		await tool.execute('t', { action: 'complete', task: '1', note: 'done' }, undefined, undefined, fakeCtx.ctx);

		fakeCtx.usagePercent.value = 10;
		await fake.fire('agent_settled', fakeCtx.ctx);
		await flush();

		// Stop-on-empty is policy-independent: no nudge (no work left), loop off.
		expect(statusLine(fakeCtx.widgets)).toContain('Ralph: off');
		expect(fakeCtx.notifications.at(-1)!.message).toContain('all TODO items are complete');
		expect(fake.userMessages).toHaveLength(1);
	});

	test('auto loop under cycleOn "task": completing a todo cycles with a recording turn', async () => {
		await writeAutoConfig({ cycleOn: allCycle('task') });
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await startLoop(fake, fakeCtx);

		const tool = autoTool(fake);
		await tool.execute('t', { action: 'add', title: 'Small step' }, undefined, undefined, fakeCtx.ctx);
		const done = await tool.execute('t', { action: 'complete', task: '1', note: 'done' }, undefined, undefined, fakeCtx.ctx);
		// Task policy: the completion ends the iteration.
		expect(done.content[0]!.text).toContain('then stop working');

		fakeCtx.usagePercent.value = 10;
		await fake.fire('agent_settled', fakeCtx.ctx);
		// The completed todo is a cycle boundary: the recording turn is queued.
		expect(statusLine(fakeCtx.widgets)).toContain('recording');
		expect(fake.userMessages.at(-1)!.text).toContain('A Ralph TODO task was just completed');

		// The recording turn settles; the fresh iteration starts per todo.
		await fake.fire('agent_settled', fakeCtx.ctx);
		await flush();
		expect(statusLine(fakeCtx.widgets)).toContain('iteration 2/10');
		// The task-policy iteration ends at the commit.
		expect(fake.userMessages.at(-1)!.text).toContain('stop working when the commit is made');
	});

	test('goal loop under cycleOn "budget": planning shares a context with execution but review starts fresh', async () => {
		await writeConfig({ cycleOn: allCycle('budget') });
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await writeFile(autoFile(), GOAL_PLANNING_WITH_LIST);
		await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });
		await fake.commands.get('ralph')!.handler('start --goal', fakeCtx.ctx);
		const tool = todoTool(fake);

		// The model records the plan but stops before starting the first task.
		await tool.execute(
			't',
			{ action: 'add-many', category: 'Plan', tasks: [{ title: 'Port the routes.' }] },
			undefined,
			undefined,
			fakeCtx.ctx
		);
		fakeCtx.usagePercent.value = 10;
		await fake.fire('agent_settled', fakeCtx.ctx);
		expect(fake.userMessages.at(-1)!.text).toContain('Continue the loop');
		expect(statusLine(fakeCtx.widgets)).toContain('iteration 1/10');

		// Completing the last task changes the phase execution → re-evaluation:
		// without this cycle the finished plan with context headroom would
		// never reach the re-evaluation prompt (the stall the policy fixes).
		await tool.execute('t', { action: 'complete', task: '1', note: 'done' }, undefined, undefined, fakeCtx.ctx);
		expect(statusLine(fakeCtx.widgets)).toContain('Ralph (goal): goal review pending');
		fakeCtx.usagePercent.value = 10;
		await fake.fire('agent_settled', fakeCtx.ctx);
		expect(fake.userMessages.at(-1)!.text).toContain('Finish up now');
		expect(statusLine(fakeCtx.widgets)).not.toContain('reviewing goal');

		await fake.fire('agent_settled', fakeCtx.ctx);
		await flush();
		expect(fake.userMessages.at(-1)!.text).toContain('This is a re-evaluation iteration');
		expect(statusLine(fakeCtx.widgets)).toContain('Ralph (goal): reviewing goal');
		await fake.fire('message_update', fakeCtx.ctx);
		expect(statusLine(fakeCtx.widgets)).toContain('Ralph (goal): reviewing goal');
	});

	const GOAL_PERMANENT_TASK = `# ralph v2

G "Keep finding risks" open

T 1 - "Continuous re-test loop (run until stopped)"
`;

	test('goal loop under cycleOn "task": a cleanly ended iteration with open tasks cycles instead of idling', async () => {
		await writeConfig({ cycleOn: allCycle('task') });
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await writeFile(autoFile(), GOAL_PERMANENT_TASK);
		await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });
		await fake.commands.get('ralph')!.handler('start --goal', fakeCtx.ctx);
		const iterationCount = fake.userMessages.length;
		expect(iterationCount).toBe(1);

		// The iteration runs: the model does work (a non-ralph tool call —
		// ralph tools manage the loop, not the job), commits, and stops without
		// completing the permanent task (it never completes) and without growing
		// the plan.
		await fake.fire('tool_execution_end', fakeCtx.ctx, { toolName: 'bash', isError: false, result: { content: [{ type: 'text', text: 'ok' }] } });
		await fake.fire('message_end', fakeCtx.ctx, { message: { role: 'assistant', stopReason: 'stop' } });
		fakeCtx.usagePercent.value = 10;
		await fake.fire('agent_settled', fakeCtx.ctx);
		await flush();

		// The ended iteration is a cycle boundary: the finish-up recording
		// turn is queued instead of the loop idling forever.
		expect(statusLine(fakeCtx.widgets)).toContain('finishing');
		expect(fake.userMessages.at(-1)!.text).toContain('The current Ralph iteration has ended');
		expect(fake.userMessages.at(-1)!.text).toContain('Finish up now');

		// The recording turn settles; the fresh iteration starts.
		await fake.fire('agent_settled', fakeCtx.ctx);
		await flush();
		expect(statusLine(fakeCtx.widgets)).toContain('iteration 2/10');
		expect(fake.userMessages.at(-1)!.text).toContain('The previous iteration ended');
	});

	test('goal loop under cycleOn "task": a cleanly ended iteration that did no work stops instead of cycling', async () => {
		await writeConfig({ cycleOn: allCycle('task') });
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await writeFile(autoFile(), GOAL_PERMANENT_TASK);
		await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });
		await fake.commands.get('ralph')!.handler('start --goal', fakeCtx.ctx);
		const iterationCount = fake.userMessages.length;

		// The model stops cleanly without a single tool call (session 01a0c340:
		// a confused small model narrated intent for 20+ iterations without
		// ever calling a tool). Cycling would only start another empty
		// iteration, so the loop stops with a clear notice instead of spinning.
		await fake.fire('message_end', fakeCtx.ctx, { message: { role: 'assistant', stopReason: 'stop' } });
		fakeCtx.usagePercent.value = 10;
		await fake.fire('agent_settled', fakeCtx.ctx);
		await flush();

		expect(statusLine(fakeCtx.widgets)).toContain('off');
		expect(fake.userMessages).toHaveLength(iterationCount);
		expect(fakeCtx.notifications.at(-1)!.message).toContain('without doing any work');
	});

	test('goal loop under cycleOn "task": an iteration that only touched ralph tools stops as a no-work stall', async () => {
		await writeConfig({ cycleOn: allCycle('task') });
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await writeFile(autoFile(), GOAL_PERMANENT_TASK);
		await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });
		await fake.commands.get('ralph')!.handler('start --goal', fakeCtx.ctx);

		// A ralph tool call is loop management, not work on the goal: the
		// iteration is a no-work stall and the loop stops.
		await fake.fire('tool_execution_end', fakeCtx.ctx, { toolName: 'ralph_todo', isError: false, result: { content: [{ type: 'text', text: 'Backlog: 1 open' }] } });
		await fake.fire('message_end', fakeCtx.ctx, { message: { role: 'assistant', stopReason: 'stop' } });
		fakeCtx.usagePercent.value = 10;
		await fake.fire('agent_settled', fakeCtx.ctx);
		await flush();

		expect(statusLine(fakeCtx.widgets)).toContain('off');
		expect(fakeCtx.notifications.at(-1)!.message).toContain('without doing any work');
	});

	test('goal loop under cycleOn "task": an errored iteration does not cycle', async () => {
		await writeConfig({ cycleOn: allCycle('task') });
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await writeFile(autoFile(), GOAL_PERMANENT_TASK);
		await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });
		await fake.commands.get('ralph')!.handler('start --goal', fakeCtx.ctx);
		const iterationCount = fake.userMessages.length;

		// The run ended in an error: the loop pauses for the user to inspect
		// instead of burning iterations on a broken provider — and no settle
		// branch may nudge the next run into the same error (session
		// 01a21370: a down provider re-injected the continue nudge after
		// every errored turn).
		await fake.fire('message_end', fakeCtx.ctx, { message: { role: 'assistant', stopReason: 'error' } });
		fakeCtx.usagePercent.value = 10;
		await fake.fire('agent_settled', fakeCtx.ctx);
		await flush();

		expect(statusLine(fakeCtx.widgets)).toContain('paused');
		expect(fake.userMessages).toHaveLength(iterationCount);
	});

	const AUTO_LONG_TASK = `# ralph v2

T 1 - "Roll out the flat configuration to every language"
`;

	async function startHumanInputLoop(mode: 'auto' | 'goal' | 'tasks', policy: 'task' | 'budget') {
		await writeConfig({ autoMode: mode === 'auto' ? 'on' : 'off', cycleOn: allCycle(policy) });
		await writeFile(autoFile(), mode === 'goal' ? GOAL_PERMANENT_TASK : RALPH_V1);
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });
		await fake.commands.get('ralph')!.handler(mode === 'goal' ? 'start --goal' : 'start', fakeCtx.ctx);
		await fake.fire('agent_start', fakeCtx.ctx);
		return { fake, fakeCtx };
	}

	for (const mode of ['auto', 'goal', 'tasks'] as const) {
		for (const policy of ['task', 'budget'] as const) {
			for (const research of [false, true]) {
				test(`human question: ${mode}/${policy}, ${research ? 'with research tools' : 'answer only'} resumes in the same context`, async () => {
					const { fake, fakeCtx } = await startHumanInputLoop(mode, policy);
					// Work before the question made Sol's answer look like an ended
					// iteration in session 01a1cb75. RPC and TUI input both count.
					await fake.fire('tool_execution_end', fakeCtx.ctx, { toolName: 'bash' });
					await fake.fire('input', fakeCtx.ctx, {
						text: 'For Windows we do WiX? What do we do for Linux? AppImage?',
						source: research ? 'rpc' : 'interactive',
						streamingBehavior: 'steer'
					});
					if (research) await fake.fire('tool_execution_end', fakeCtx.ctx, { toolName: 'read' });
					await fake.fire('message_end', fakeCtx.ctx, { message: { role: 'assistant', stopReason: 'stop' } });
					await fake.fire('agent_settled', fakeCtx.ctx);

					expect(fake.userMessages).toHaveLength(2);
					expect(fake.userMessages.at(-1)!.text).toContain('Continue the current Ralph iteration in the same context');
					expect(fake.userMessages.at(-1)!.text).not.toContain('Finish up now');
					expect(fake.userMessages.at(-1)!.options).toEqual({ triggerTurn: true, deliverAs: 'followUp' });
					expect(statusLine(fakeCtx.widgets)).toContain('iteration 1/10');
					expect((stateEntries(fake).at(-1)!.data as { cycleQueued: boolean }).cycleQueued).toBe(false);
					expect(fakeCtx.compactCalls).toHaveLength(0);
				});
			}
		}
	}

	test('human question: queued follow-up survives agent_start; a no-work answer gets only one nudge', async () => {
		const { fake, fakeCtx } = await startHumanInputLoop('auto', 'budget');
		await fake.fire('input', fakeCtx.ctx, {
			text: 'Can the build be quicker?', source: 'interactive', streamingBehavior: 'followUp'
		});
		// Pi drains queued follow-ups into another low-level run before the
		// final settle. Its agent_start must not forget the human input.
		await fake.fire('agent_start', fakeCtx.ctx);
		await fake.fire('message_end', fakeCtx.ctx, { message: { role: 'assistant', stopReason: 'stop' } });
		await fake.fire('agent_settled', fakeCtx.ctx);
		expect(fake.userMessages.at(-1)!.text).toContain('Continue the current Ralph iteration in the same context');

		const nudge = fake.userMessages.at(-1)!.text;
		await fake.fire('input', fakeCtx.ctx, { text: nudge, source: 'extension' });
		await fake.fire('agent_start', fakeCtx.ctx);
		await fake.fire('message_end', fakeCtx.ctx, { message: { role: 'assistant', stopReason: 'stop' } });
		await fake.fire('agent_settled', fakeCtx.ctx);
		// The nudge cannot re-arm itself and spin forever on a stuck model.
		expect(fake.userMessages).toHaveLength(2);
		expect(fakeCtx.notifications.at(-1)!.message).toContain('without doing any work');
	});

	for (const boundary of ['context', 'completion', 'requested-cycle', 'abort', 'error', 'stop', 'decision', 'empty'] as const) {
		test(`human question: ${boundary} takes precedence over the same-context nudge`, async () => {
			const { fake, fakeCtx } = await startHumanInputLoop('auto', 'task');
			await fake.fire('input', fakeCtx.ctx, { text: 'What about Linux?', source: 'interactive' });
			await fake.fire('message_end', fakeCtx.ctx, { message: { role: 'assistant', stopReason: 'stop' } });
			if (boundary === 'context') fakeCtx.usagePercent.value = 55;
			if (boundary === 'completion') {
				await todoTool(fake).execute('t', { action: 'complete', task: '1', note: 'verified' }, undefined, undefined, fakeCtx.ctx);
			}
			if (boundary === 'requested-cycle') {
				await (fake.tools.get('ralph_cycle') as Tool).execute('t', { note: 'Need a fresh approach' }, undefined, undefined, fakeCtx.ctx);
			}
			if (boundary === 'abort' || boundary === 'error') {
				await fake.fire('message_end', fakeCtx.ctx, {
					message: { role: 'assistant', stopReason: boundary === 'abort' ? 'aborted' : 'error' }
				});
			}
			if (boundary === 'stop') await fake.commands.get('ralph')!.handler('stop', fakeCtx.ctx);
			if (boundary === 'decision') {
				await (fake.tools.get('ralph_request_decision') as Tool).execute('t', { question: 'Which Linux format?' }, undefined, undefined, fakeCtx.ctx);
			}
			if (boundary === 'empty') await writeFile(autoFile(), '# ralph v2\n');
			await fake.fire('agent_settled', fakeCtx.ctx);
			expect(fake.userMessages.some((m) => m.text.includes('Continue the current Ralph iteration in the same context'))).toBe(false);
			if (boundary === 'context' || boundary === 'completion' || boundary === 'requested-cycle') {
				expect(fake.userMessages).toHaveLength(2);
			} else {
				expect(fake.userMessages).toHaveLength(1);
			}
		});
	}

	test('human question: natural resumption and task completion still take the normal cycle', async () => {
		const { fake, fakeCtx } = await startHumanInputLoop('auto', 'task');
		await fake.fire('input', fakeCtx.ctx, { text: 'What about Linux?', source: 'interactive' });
		// Qwen-style behavior: answer and keep working without needing a nudge.
		await fake.fire('tool_execution_end', fakeCtx.ctx, { toolName: 'bash' });
		await todoTool(fake).execute('t', { action: 'complete', task: '1', note: 'verified' }, undefined, undefined, fakeCtx.ctx);
		await fake.fire('message_end', fakeCtx.ctx, { message: { role: 'assistant', stopReason: 'stop' } });
		await fake.fire('agent_settled', fakeCtx.ctx);
		expect(fake.userMessages.at(-1)!.text).toContain('A Ralph TODO task was just completed');
		expect(fake.userMessages).toHaveLength(2);

		// The human-input allowance was consumed by that settle; it cannot leak
		// through the recording turn into the fresh iteration.
		await fake.fire('agent_start', fakeCtx.ctx);
		await fake.fire('message_end', fakeCtx.ctx, { message: { role: 'assistant', stopReason: 'stop' } });
		await fake.fire('agent_settled', fakeCtx.ctx);
		await flush();
		await fake.fire('agent_start', fakeCtx.ctx);
		await fake.fire('message_end', fakeCtx.ctx, { message: { role: 'assistant', stopReason: 'stop' } });
		await fake.fire('agent_settled', fakeCtx.ctx);
		expect(fakeCtx.notifications.at(-1)!.message).toContain('without doing any work');
		expect(fake.userMessages).toHaveLength(3);
	});

	test('extension input cannot turn an ordinary iteration end into a human-answer nudge', async () => {
		const { fake, fakeCtx } = await startHumanInputLoop('auto', 'budget');
		await fake.fire('input', fakeCtx.ctx, { text: 'An extension instruction', source: 'extension' });
		await fake.fire('tool_execution_end', fakeCtx.ctx, { toolName: 'bash' });
		await fake.fire('message_end', fakeCtx.ctx, { message: { role: 'assistant', stopReason: 'stop' } });
		await fake.fire('agent_settled', fakeCtx.ctx);
		expect(fake.userMessages.at(-1)!.text).toContain('The current Ralph iteration has ended');
	});

	test('auto loop under cycleOn "task": a cleanly ended mid-task iteration with work cycles instead of idling', async () => {
		await writeAutoConfig({ cycleOn: allCycle('task') });
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await writeFile(autoFile(), AUTO_LONG_TASK);
		await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });
		await fake.commands.get('ralph')!.handler('start', fakeCtx.ctx);
		const iterationCount = fake.userMessages.length;
		expect(iterationCount).toBe(1);

		// The iteration runs: the model commits verified work on a task that does
		// not fit in one iteration, checkpoints the remainder, and stops cleanly
		// per the iteration prompt's closing step without completing the task
		// (session 01a1b08f: the loop idled for hours instead of cycling).
		await fake.fire('tool_execution_end', fakeCtx.ctx, { toolName: 'bash', isError: false, result: { content: [{ type: 'text', text: 'ok' }] } });
		await fake.fire('message_end', fakeCtx.ctx, { message: { role: 'assistant', stopReason: 'stop' } });
		fakeCtx.usagePercent.value = 10;
		await fake.fire('agent_settled', fakeCtx.ctx);
		await flush();

		// The ended iteration is a cycle boundary: the finish-up recording turn
		// is queued instead of the loop idling for the user to type "continue".
		expect(statusLine(fakeCtx.widgets)).toContain('finishing');
		expect(fake.userMessages.at(-1)!.text).toContain('The current Ralph iteration has ended');
		expect(fake.userMessages.at(-1)!.text).toContain('Finish up now');

		// The recording turn settles; the fresh iteration starts with the
		// iteration-ended context note (not the "first iteration" note).
		await fake.fire('agent_settled', fakeCtx.ctx);
		await flush();
		expect(statusLine(fakeCtx.widgets)).toContain('iteration 2/10');
		expect(fake.userMessages.at(-1)!.text).toContain('The previous iteration ended');
		expect(fake.userMessages.at(-1)!.text).not.toContain('This is the first iteration');
	});

	test('auto loop under cycleOn "budget": a cleanly ended mid-task iteration with work cycles instead of idling', async () => {
		await writeAutoConfig({ cycleOn: allCycle('budget') });
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await writeFile(autoFile(), AUTO_LONG_TASK);
		await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });
		await fake.commands.get('ralph')!.handler('start', fakeCtx.ctx);

		// No task completed (the continue nudge must not fire): the model stops
		// mid-task with work done, under the context budget.
		await fake.fire('tool_execution_end', fakeCtx.ctx, { toolName: 'bash', isError: false, result: { content: [{ type: 'text', text: 'ok' }] } });
		await fake.fire('message_end', fakeCtx.ctx, { message: { role: 'assistant', stopReason: 'stop' } });
		fakeCtx.usagePercent.value = 10;
		await fake.fire('agent_settled', fakeCtx.ctx);
		await flush();

		expect(statusLine(fakeCtx.widgets)).toContain('finishing');
		expect(fake.userMessages.at(-1)!.text).toContain('The current Ralph iteration has ended');

		// The recording turn settles; the fresh iteration starts.
		await fake.fire('agent_settled', fakeCtx.ctx);
		await flush();
		expect(statusLine(fakeCtx.widgets)).toContain('iteration 2/10');
		expect(fake.userMessages.at(-1)!.text).toContain('The previous iteration ended');
	});

	test('auto loop under cycleOn "budget": a completion with open work still gets the continue nudge, not the cycle', async () => {
		await writeAutoConfig({ cycleOn: allCycle('budget') });
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await writeFile(
			autoFile(),
			'# ralph v2\n\nT 1 - "First half"\n\nT 2 - "Second half"\n'
		);
		await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });
		await fake.commands.get('ralph')!.handler('start', fakeCtx.ctx);

		// The model completes task 1 (work + ralph_todo complete) and stops
		// cleanly with task 2 still open: the budget loop must continue in the
		// same context instead of cycling.
		await fake.fire('tool_execution_end', fakeCtx.ctx, { toolName: 'bash', isError: false, result: { content: [{ type: 'text', text: 'ok' }] } });
		const todo = autoTool(fake);
		await todo.execute('t', { action: 'complete', task: '1', note: 'Verified with bun test.' }, undefined, undefined, fakeCtx.ctx);
		await fake.fire('message_end', fakeCtx.ctx, { message: { role: 'assistant', stopReason: 'stop' } });
		fakeCtx.usagePercent.value = 10;
		await fake.fire('agent_settled', fakeCtx.ctx);
		await flush();

		expect(statusLine(fakeCtx.widgets)).toContain('iteration 1/10');
		expect(fake.userMessages.at(-1)!.text).toContain('Continue the loop');
		expect(fake.userMessages.at(-1)!.text).not.toContain('Finish up now');
	});

	test('auto loop under cycleOn "task": a cleanly ended iteration that did no work stops instead of cycling', async () => {
		await writeAutoConfig({ cycleOn: allCycle('task') });
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await writeFile(autoFile(), AUTO_LONG_TASK);
		await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });
		await fake.commands.get('ralph')!.handler('start', fakeCtx.ctx);
		const iterationCount = fake.userMessages.length;

		// The model stops cleanly without a single tool call: cycling would only
		// start another empty iteration, so the loop stops with a clear notice
		// instead of spinning.
		await fake.fire('message_end', fakeCtx.ctx, { message: { role: 'assistant', stopReason: 'stop' } });
		fakeCtx.usagePercent.value = 10;
		await fake.fire('agent_settled', fakeCtx.ctx);
		await flush();

		// The stopped auto loop falls back to the armed auto mode word.
		expect(statusLine(fakeCtx.widgets)).toContain('Ralph: auto');
		expect(fake.userMessages).toHaveLength(iterationCount);
		expect(fakeCtx.notifications.at(-1)!.message).toContain('without doing any work');
		expect(fakeCtx.notifications.at(-1)!.message).toContain('re-arm the loop');
	});

	test('D1: update rewrites a planned task in the task loop (title and body)', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await startLoop(fake, fakeCtx);

		const tool = todoTool(fake);
		const updated = await tool.execute(
			't',
			{ action: 'update', task: '1', title: 'Task one (revised)', body: '- replanned' },
			undefined,
			undefined,
			fakeCtx.ctx
		);
		expect(updated.content[0]!.text).toContain('Updated task 1 "Task one (revised)"');
		const file = readBacklog();
		expect(file.listTasks().map((t) => t.title)).toContain('Task one (revised)');
		expect(file.listTasks()[0]?.body).toContain('- replanned');
		// The old title is gone: no duplicate was created.
		expect(file.listTasks().map((t) => t.title)).not.toContain('Task one');
	});

	test('D2: add-many records a batch in the auto loop', async () => {
		await writeAutoConfig();
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await startLoop(fake, fakeCtx);

		const tool = autoTool(fake);
		const added = await tool.execute(
			't',
			{ action: 'add-many', category: 'General', tasks: [{ title: 'First step' }, { title: 'Second step' }] },
			undefined,
			undefined,
			fakeCtx.ctx
		);
		expect(added.content[0]!.text).toContain('Added 2 tasks');
		const titles = readBacklog().listTasks().map((t) => t.title);
		expect(titles).toContain('First step');
		expect(titles).toContain('Second step');
	});

	test('D3: move reorders tasks in the auto loop', async () => {
		await writeAutoConfig();
		// The auto loop starts from an empty session file (the outer fixture
		// is a task-loop backlog).
		await rm(autoFile(), { force: true });
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await startLoop(fake, fakeCtx);

		const tool = autoTool(fake);
		await tool.execute('t', { action: 'add', title: 'First step' }, undefined, undefined, fakeCtx.ctx);
		await tool.execute('t', { action: 'add', title: 'Second step' }, undefined, undefined, fakeCtx.ctx);
		const moved = await tool.execute('t', { action: 'move', task: '2', direction: 'up' }, undefined, undefined, fakeCtx.ctx);
		expect(moved.content[0]!.text).toContain('Moved task');
		expect(readBacklog().listTasks().map((t) => t.title)).toEqual(['Second step', 'First step']);
	});

	test('D4: next skips Findings reference entries on the session backlog', async () => {
		await writeFile(
			autoFile(),
			'# ralph v2\n\nT 1 - "Findings: root cause was the cache"\n\nT 2 - "Real work"\n'
		);
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });

		const tool = todoTool(fake);
		const next = await tool.execute('t', { action: 'next' }, undefined, undefined, fakeCtx.ctx);
		// Reference entries ("Findings: ") are not work items.
		expect(next.content[0]!.text).toContain('Real work');
		expect(next.content[0]!.text).not.toContain('Findings:');
	});

	test('D5: idle reads target the session ralph file', async () => {
		await writeFile(
			autoFile(),
			'# ralph v2\n\nM list "General"\n\nT 1 General "Session only"\n'
		);
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });

		const tool = todoTool(fake);
		const listed = await tool.execute('t', { action: 'list' }, undefined, undefined, fakeCtx.ctx);
		expect(listed.content[0]!.text).toContain('Session only');
		expect(listed.content[0]!.text).not.toContain('Task one');
	});
});

describe('ralph-loop extension (global config store)', () => {
	const storePath = () => join(agentDir, 'ralph', 'config.json');
	const fullConfig = (extra: Record<string, unknown> = {}) =>
		({ contextThresholds: {}, dndMode: false, maxIterations: 10, compactionMode: true, autoMode: 'off', cycleOn: { tasks: 'task', goal: 'task', auto: 'budget' }, ...extra });

	const writeStore = (store: { defaults?: Record<string, unknown>; dirs?: Record<string, unknown>; overrides?: Record<string, unknown> }) =>
		writeFile(storePath(), `${JSON.stringify(store, null, '\t')}\n`);

	const readStore = () =>
		readFile(storePath(), 'utf8').then(
			(raw) => JSON.parse(raw) as {
				defaults?: Record<string, unknown>; dirs?: Record<string, Record<string, unknown>>;
				overrides?: { defaults?: Record<string, string>; dirs?: Record<string, Record<string, Record<string, string>>> };
			}
		);

	test('config changes are saved to the dirs section, keyed by directory and default branch', async () => {
		await writeFile(autoFile(), RALPH_V1);
		await writeStore({ dirs: { [dir]: { default: fullConfig({ autoMode: 'on' }) } } });
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await startLoop(fake, fakeCtx);

		// stop --force on the auto loop persists the auto mode off.
		await fake.commands.get('ralph')!.handler('stop --force', fakeCtx.ctx);
		await flush();

		const store = await readStore();
		expect(Object.keys(store.overrides!.dirs!)).toEqual([dir]);
		expect(store.overrides!.dirs![dir]!.default).toEqual({ autoMode: 'off' });
		expect(store.dirs![dir]!.default).toMatchObject({ autoMode: 'on' });
		// The legacy project file is no longer rewritten.
		const project = JSON.parse(await readFile(join(dir, '.pi', 'ralph-loop.json'), 'utf8')) as { autoMode?: string };
		expect(project.autoMode).toBeUndefined();
	});

	test('git repo: the setting is saved under the current branch, keeping the default entry', async () => {
		const repo = join(dir, 'repo');
		await mkdir(repo, { recursive: true });
		execFileSync('git', ['init', '-q'], { cwd: repo });
		execFileSync('git', ['checkout', '-q', '-b', 'feature'], { cwd: repo });
		await writeFile(autoFile(), RALPH_V1);
		// The branch has no entry of its own: the loop arms from the directory's default entry.
		await writeStore({ dirs: { [repo]: { default: fullConfig({ autoMode: 'on' }) } } });
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(repo);
		await startLoop(fake, fakeCtx);

		await fake.commands.get('ralph')!.handler('stop --force', fakeCtx.ctx);
		await flush();

		const store = await readStore();
		expect(store.overrides!.dirs![repo]!['refs/heads/feature']).toEqual({ autoMode: 'off' });
		expect(store.dirs![repo]!.default).toMatchObject({ autoMode: 'on' });
	});

	test('git repo: a branch entry overrides the directory default', async () => {
		const repo = join(dir, 'repo');
		await mkdir(repo, { recursive: true });
		execFileSync('git', ['init', '-q'], { cwd: repo });
		execFileSync('git', ['checkout', '-q', '-b', 'feature'], { cwd: repo });
		await writeFile(autoFile(), RALPH_V1);
		await writeStore({
			dirs: { [repo]: { default: fullConfig({ maxIterations: 7 }), feature: fullConfig({ maxIterations: 4 }) } }
		});
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(repo);
		await startLoop(fake, fakeCtx);

		expect(statusLine(fakeCtx.widgets)).toContain('iteration 1/4');
	});

	test('git repo: a branch without its own entry falls back to the directory default', async () => {
		const repo = join(dir, 'repo');
		await mkdir(repo, { recursive: true });
		execFileSync('git', ['init', '-q'], { cwd: repo });
		execFileSync('git', ['checkout', '-q', '-b', 'feature'], { cwd: repo });
		await writeFile(autoFile(), RALPH_V1);
		await writeStore({ dirs: { [repo]: { default: fullConfig({ maxIterations: 7 }) } } });
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(repo);
		await startLoop(fake, fakeCtx);

		expect(statusLine(fakeCtx.widgets)).toContain('iteration 1/7');
	});

	test('a directory without any entry falls back to the defaults section', async () => {
		await writeFile(autoFile(), RALPH_V1);
		await rm(join(dir, '.pi', 'ralph-loop.json')); // no legacy project file either
		await writeStore({ defaults: fullConfig({ maxIterations: 5 }) });
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await startLoop(fake, fakeCtx);

		expect(statusLine(fakeCtx.widgets)).toContain('iteration 1/5');
	});

	test('a directory entry overrides the defaults section', async () => {
		await writeFile(autoFile(), RALPH_V1);
		await writeStore({
			defaults: fullConfig({ maxIterations: 5 }),
			dirs: { [dir]: { default: fullConfig({ maxIterations: 8 }) } }
		});
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await startLoop(fake, fakeCtx);

		expect(statusLine(fakeCtx.widgets)).toContain('iteration 1/8');
	});

	test('a store entry with rotateOn stays readable after saving an unrelated override', async () => {
		await writeFile(autoFile(), RALPH_V1);
		// A config saved before the rename: the per-mode policy under the old key, no cycleOn.
		const { cycleOn: _cycleOn, ...noCycleOn } = fullConfig({ autoMode: 'on' });
		await writeStore({ dirs: { [dir]: { default: { ...noCycleOn, rotateOn: { tasks: 'budget', goal: 'budget', auto: 'budget' } } } } });
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await startLoop(fake, fakeCtx);

		// The old-key policy is in effect for the loop…
		expect(statusLine(fakeCtx.widgets)).toContain('cycle: budget');

		// A save writes only the edited value and leaves the legacy policy intact.
		await fake.commands.get('ralph')!.handler('stop --force', fakeCtx.ctx);

		const store = await readStore();
		expect(store.overrides!.dirs![dir]!.default).toEqual({ autoMode: 'off' });
		expect(store.dirs![dir]!.default).toMatchObject({ rotateOn: { tasks: 'budget', goal: 'budget', auto: 'budget' } });
	});

	test('saving a config keeps the defaults section intact', async () => {
		await writeFile(autoFile(), RALPH_V1);
		await writeStore({
			defaults: fullConfig({ maxIterations: 5 }),
			dirs: { [dir]: { default: fullConfig({ autoMode: 'on' }) } }
		});
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await startLoop(fake, fakeCtx);

		await fake.commands.get('ralph')!.handler('stop --force', fakeCtx.ctx);
		await flush();

		const store = await readStore();
		expect(store.defaults).toMatchObject({ maxIterations: 5 });
		expect(store.overrides!.dirs![dir]!.default).toEqual({ autoMode: 'off' });
	});

	test('the legacy project file beats the defaults section', async () => {
		await writeFile(autoFile(), RALPH_V1);
		await writeFile(
			join(dir, '.pi', 'ralph-loop.json'),
			`${JSON.stringify(fullConfig({ maxIterations: 3 }), null, '\t')}\n`
		);
		await writeStore({ defaults: fullConfig({ maxIterations: 5 }) });
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await startLoop(fake, fakeCtx);

		expect(statusLine(fakeCtx.widgets)).toContain('iteration 1/3');
	});

	test('a shadowed legacy project file is reported as ignored', async () => {
		await writeFile(autoFile(), RALPH_V1);
		// The outer beforeEach already wrote the legacy project file; the store entry wins.
		await writeStore({ dirs: { [dir]: { default: fullConfig({ maxIterations: 8 }) } } });
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await startLoop(fake, fakeCtx);

		expect(statusLine(fakeCtx.widgets)).toContain('iteration 1/8');
		const note = fakeCtx.notifications.find((n) => n.message.includes('legacy Ralph config'));
		expect(note?.message).toContain('ignored');
		expect(note?.message).toContain(join(dir, '.pi', 'ralph-loop.json'));
		expect(note?.type).toBe('warning');
	});

	test('the legacy project file is loaded when the global store has no entry', async () => {
		await writeFile(autoFile(), RALPH_V1);
		await writeFile(
			join(dir, '.pi', 'ralph-loop.json'),
			`${JSON.stringify(fullConfig({ maxIterations: 3 }), null, '\t')}\n`
		);
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await startLoop(fake, fakeCtx);

		expect(statusLine(fakeCtx.widgets)).toContain('iteration 1/3');
		// The legacy file is read-only: the user is pointed at it so it can go away.
		const note = fakeCtx.notifications.find((n) => n.message.includes('legacy Ralph config'));
		expect(note?.message).toContain(join(dir, '.pi', 'ralph-loop.json'));
		expect(note?.type).toBe('warning');
	});

	/** Open the config UI and return its input/render handle. */
	const openConfigUi = async (
		fake: ReturnType<typeof createFakePi>,
		fakeCtx: FakeCtx
	): Promise<{ render: (width: number) => string[]; handleInput: (data: string) => void }> => {
		const created: unknown[] = [];
		fakeCtx.customControl.factoryHook = (component) => created.push(component);
		await fake.commands.get('ralph')!.handler('config', fakeCtx.ctx);
		await new Promise((resolve) => setTimeout(resolve, 50));
		fakeCtx.customControl.factoryHook = undefined;
		const view = created[0] as { render: (width: number) => string[]; handleInput: (data: string) => void };
		expect(view).toBeDefined();
		return view;
	};

	/** Switch the scope to the global defaults and set Maximum iterations to value. */
	const setMaxIterationsInDefaults = (view: { handleInput: (data: string) => void }, value: string) => {
		view.handleInput('\r'); // Save to: local → global defaults
		for (let i = 0; i < 4; i++) view.handleInput('\x1b[B'); // to Maximum iterations
		view.handleInput('\r'); // open the numeric submenu (seeded with the defaults value)
		view.handleInput('\x15'); // clear the input (ctrl+u)
		view.handleInput(value);
		view.handleInput('\r'); // submit
	};

	test('the config UI saves to the defaults section in the global scope', async () => {
		// The SettingsList theme needs pi's interactive theme initialized.
		initTheme();
		await writeFile(autoFile(), RALPH_V1);
		await writeStore({
			defaults: fullConfig({ maxIterations: 5 }),
			dirs: { [dir]: { default: fullConfig({ maxIterations: 8 }) } }
		});
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await startLoop(fake, fakeCtx);
		expect(statusLine(fakeCtx.widgets)).toContain('iteration 1/8');

		const view = await openConfigUi(fake, fakeCtx);
		setMaxIterationsInDefaults(view, '7');
		await flush();

		const store = await readStore();
		expect(store.overrides!.defaults).toEqual({ maxIterations: '7' });
		expect(store.defaults).toMatchObject({ maxIterations: 5 });
		// The directory's own setting is untouched.
		expect(store.dirs![dir]!.default).toMatchObject({ maxIterations: 8 });
		expect(fakeCtx.notifications.at(-1)?.message).toContain('Ralph Global setting saved');
		// The directory has its own setting: this session keeps it.
		expect(statusLine(fakeCtx.widgets)).toContain('iteration 1/8');
	});

	test('editing the global defaults applies to a directory without its own setting', async () => {
		initTheme();
		await writeFile(autoFile(), RALPH_V1);
		await rm(join(dir, '.pi', 'ralph-loop.json')); // no legacy project file either
		await writeStore({ defaults: fullConfig({ maxIterations: 5 }) });
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await startLoop(fake, fakeCtx);
		expect(statusLine(fakeCtx.widgets)).toContain('iteration 1/5');

		const view = await openConfigUi(fake, fakeCtx);
		setMaxIterationsInDefaults(view, '7');
		await flush();

		// The directory resolves from the defaults: the change applies here too.
		expect(statusLine(fakeCtx.widgets)).toContain('iteration 1/7');
		const store = await readStore();
		expect(store.overrides!.defaults).toEqual({ maxIterations: '7' });
		// No directory entry was created by the defaults edit.
		expect(store.overrides!.dirs).toBeUndefined();
	});

	test('config rows follow the selected scope even when a Session override is in use', async () => {
		initTheme();
		await writeFile(autoFile(), RALPH_V1);
		await writeStore({
			defaults: fullConfig({ maxIterations: 5, autoMode: 'on' }),
			dirs: { [dir]: { default: fullConfig({ maxIterations: 8 }) } }
		});
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });

		const view = await openConfigUi(fake, fakeCtx);
		const render = (width = 110) => stripVTControlCharacters(view.render(width).join('\n'));
		const input = (...keys: string[]) => keys.forEach(key => view.handleInput(key));
		const downToLimit = () => input('\x1b[B', '\x1b[B', '\x1b[B', '\x1b[B');
		expect(render()).toMatch(/Maximum iterations\s+8\s+·\s+In use: 8 \(Directory\)/);
		input('\r', '\r'); // Session
		expect(render()).toMatch(/Maximum iterations\s+Unset\s+·\s+In use: 8 \(Directory\)/);
		downToLimit();
		input('\r', '\x15', '7', '\r');
		expect(render()).toMatch(/Maximum iterations\s+7\s+·\s+In use: 7 \(Session\)/);
		input('\x1b[A', '\x1b[A', '\x1b[A', '\x1b[A', '\r', '\r'); // Session → Directory → Global
		expect(render()).toMatch(/Maximum iterations\s+5\s+·\s+In use: 7 \(Session\)/);
		downToLimit();
		expect(render(42)).toMatch(/Maximum iterations\s+5\s*│/);
		expect(render(42)).toContain('In use: 7 (Session)');
		input('\r');
		expect(render()).toContain('In use: 7 (Session) · Global: 5');
		expect(render(42)).toContain('In use: 7 (Session)');
		expect(render(42)).toContain('Global: 5');
	});

	test('Models keyboard edits persist independent local and global profiles across sessions and Git branches', async () => {
		await rm(join(dir, '.pi', 'ralph-loop.json'));
		const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'ignore' });
		git('init', '-q', '-b', 'primary');
		git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'Initial', '--allow-empty');
		const strong = { provider: 'p', id: 'strong', reasoning: true };
		const fast = { provider: 'p', id: 'fast', reasoning: false };
		const openSession = async () => {
			const fake = createFakePi();
			const ui = createFakeCtx(dir);
			Object.assign(ui.ctx, { model: fast, modelRegistry: { getAvailable: () => [strong, fast] } });
			extension(fake.pi as never);
			await fake.fire('session_start', ui.ctx, { reason: 'new' });
			return { fake, ui, ...await openLoopSettings(fake, ui) };
		};
		let view = await openSession();
		const rows = () => stripVTControlCharacters(view.render(110).join('\n'));
		const key = (key: string) => view.handleInput(key);
		const enter = () => key('\r');
		const down = () => key('\x1b[B');
		const models = () => { key('\x1b[Z'); key('\x1b[Z'); };
		setMaxIterationsInDefaults(view, '7'); // also sets scope to Global
		models();
		expect(rows()).toMatch(/Save to\s+Global/);
		down(); enter(); down(); enter(); // Global: Investigate = p/strong
		down(); enter(); // Global: Investigate thinking = off
		expect(rows()).toMatch(/Investigate model\s+p\/strong/);
		expect(rows()).toMatch(/Investigate thinking\s+off/);
		await view.fake.fire('session_shutdown', view.ui.ctx);

		view = await openSession();
		expect(rows()).toMatch(/Maximum iterations\s+Unset\s+·\s+In use: 7 \(Global\)/);
		models();
		expect(rows()).toMatch(/Save to\s+Directory/);
		expect(rows()).toMatch(/Investigate model\s+Unset\s+·\s+In use: p\/strong \(Global\)/);
		down(); enter(); down(); enter(); // Local: Investigate = p/fast
		down(); enter(); // Local: Investigate thinking = inherit (fast only supports off)
		key('\x1b[A'); key('\x1b[A'); enter(); // view Global again
		expect(rows()).toMatch(/Investigate model\s+p\/strong\s+·\s+In use: p\/fast \(Directory\)/);
		expect(rows()).toMatch(/Investigate thinking\s+off\s+·\s+In use: inherit \(Directory\)/);
		down(); enter();
		expect(rows()).toContain('In use: p/fast (Directory) · Global: p/strong');
		key('\x1b');
		await view.fake.fire('session_shutdown', view.ui.ctx);
		expect((await readStore()).overrides!.dirs![dir]!['refs/heads/primary']).toEqual({
			'worker.investigate.model': 'p/fast', 'worker.investigate.thinking': 'inherit'
		});
		expect(view.fake.entries.some(entry => entry.customType === 'ralph-worker-models')).toBeFalse();

		git('switch', '-qc', 'other');
		view = await openSession();
		expect(rows()).toMatch(/Maximum iterations\s+Unset\s+·\s+In use: 7 \(Global\)/);
		down(); down(); enter(); // save Local Loop only (DND)
		models();
		expect(rows()).toMatch(/Investigate model\s+Unset\s+·\s+In use: p\/strong \(Global\)/);
		await view.fake.fire('session_shutdown', view.ui.ctx);
		view = await openSession();
		expect(rows()).toMatch(/Do Not Disturb\s+enabled\s+·\s+In use: enabled \(Directory\)/);
		models();
		expect(rows()).toMatch(/Investigate model\s+Unset\s+·\s+In use: p\/strong \(Global\)/);
		expect(rows()).toMatch(/Investigate thinking\s+Unset\s+·\s+In use: off \(Global\)/);

		git('switch', '-q', 'primary');
		view = await openSession();
		expect(rows()).toMatch(/Maximum iterations\s+Unset\s+·\s+In use: 7 \(Global\)/);
		expect(rows()).toMatch(/Do Not Disturb\s+Unset\s+·\s+In use: disabled \(Default\)/);
		models();
		expect(rows()).toMatch(/Investigate model\s+p\/fast/);
		expect(rows()).toMatch(/Investigate thinking\s+inherit/);
	});

	test('Context shows the active override without reordering the list, including inherited duplicates', async () => {
		execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
		const model = { provider: 'openai-codex', id: 'gpt-6.3-astra', contextWindow: 128000 };
		const current = `${model.provider}/${model.id}`;
		const others = Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`another/model-${i}`, 0.6]));
		await writeStore({
			defaults: fullConfig({ contextThresholds: { ...others, [current]: 0.7 } }),
			dirs: { [dir]: { main: fullConfig({ contextThresholds: { [current]: 0.7 } }) } },
			overrides: { dirs: { [dir]: { 'refs/heads/main': { 'contextThreshold:__default__': '80%' } } } }
		});
		const fake = createFakePi();
		extension(fake.pi as never);
		const ui = createFakeCtx(dir);
		Object.assign(ui.ctx, { model, modelRegistry: { getAvailable: () => [model] } });
		await fake.fire('session_start', ui.ctx, { reason: 'startup' });
		const view = await openLoopSettings(fake, ui);
		const input = (...keys: string[]) => keys.forEach(key => view.handleInput(key));
		const text = (width = 90) => stripVTControlCharacters(view.render(width).join('\n'));
		const down = '\x1b[B';
		input('\t');
		for (const width of [90, 42]) {
			expect(text(width)).toContain('Active: 70% · Directory model override');
			expect(text(width)).toContain(current);
			expect(text(width)).toMatch(/Default threshold\s+80%/);
			expect(text(width)).toMatch(/Model overrides\s+70%/);
			expect(text(width)).not.toContain('In use: 80%');
		}
		input(down);
		const selected = (width = 90) => text(width).split('\n').find(line => line.includes('→ Default threshold'));
		expect(selected()).toMatch(/→ Default threshold +80% +· +Active: 70% \(Directory model override\)/);
		expect(selected(64)).toContain('Active: 70%');
		expect(selected(42)).toContain('80%→70%');
		input('\r');
		expect(text()).toContain('Active: 70% · Directory model override');
		expect(text()).toContain('Fallback: 80% (Directory)');
		expect(text()).not.toContain('In use: 80%');
		input('\x1b', down, down, down, down, '\r');
		for (const width of [90, 42]) {
			expect(text(width)).toContain('Model overrides (7)');
			expect(text(width)).toContain('↑↓');
			expect(text(width)).toContain('→ + Add model override');
			expect(text(width)).toContain('another/model-5');
			expect(text(width).indexOf(`70% ${current}`)).toBeGreaterThan(text(width).indexOf('another/model-5'));
		}
		const toCurrent = Array(7).fill(down);
		input(...toCurrent);
		expect(text()).toContain(`→ 70% ${current}`);
		expect(text()).toContain('Saved: 70% · In use: 70% (Directory)');
		input('\r', '\x15', '\r'); // clearing Directory reveals the same Global override
		expect(text()).toContain('Active: 70% · Global model override');
		input('\x1b[A', '\x1b[A', '\x1b[A', '\x1b[A', '\x1b[A', '\r'); // Save to Global
		input(down, down, down, down, down, '\r', ...toCurrent, '\r', '\x15', '\r');
		expect(text()).toContain('Active: 80% · Directory fallback');
		expect(text()).toMatch(/Model overrides\s+6 configured/);
		await fake.fire('session_shutdown', ui.ctx);
	});

	test('Context summary and loop status follow the active provider/model and default fallback', async () => {
		const { fake, ui, state } = await freshLoop();
		const model = { provider: 'openai', id: 'gpt-4o', contextWindow: 128000 };
		const other = { ...model, provider: 'other' };
		Object.assign(ui.ctx, { model, modelRegistry: { getAvailable: () => [model, other] } });
		const view = await openLoopSettings(fake, ui);
		const input = (...keys: string[]) => keys.forEach(key => view.handleInput(key));
		const text = () => stripVTControlCharacters(view.render(90).join('\n'));
		const down = '\x1b[B';
		input('\t', down, down, down, down, down, '\r', '\r');
		expect(text()).toContain('Search available models');
		input('openai', '\r', '\x15', '67', '\r');
		expect(text()).toMatch(/Model overrides\s+67% current · 1 configured/);
		const check = (provider: string, percent: number, source: string) => {
			expect(text()).not.toContain('In use: None');
			const kind = source === 'Default' ? 'fallback' : 'model override';
			expect(text()).toContain(`Active: ${percent}% · ${source} ${kind} · ${provider}/gpt-4o`);
			expect(statusLine(ui.widgets)).toContain(`10% / ${percent}%`);
			expect(state()).toMatchObject({ contextThreshold: percent / 100 });
		};
		check('openai', 67, 'Directory');
		for (const next of [other, model]) {
			Object.assign(ui.ctx, { model: next });
			await fake.fire('model_select', ui.ctx, { model: next });
			if (next === other) check('other', 50, 'Default');
			else check('openai', 67, 'Directory');
		}
		input('\r', down, '\r', '\x15', '\r'); // clear the Directory override
		expect(text()).toMatch(/Model overrides\s+0 configured/);
		check('openai', 50, 'Default');
		await fake.fire('session_shutdown', ui.ctx);
	});

	test('Context opens with the effective model override, independent of the fallback and save scope', async () => {
		const { fake, ui } = await freshLoop();
		const model = { provider: 'openai', id: 'gpt-4o', contextWindow: 128000 };
		Object.assign(ui.ctx, { model, modelRegistry: { getAvailable: () => [model] } });
		let view = await openLoopSettings(fake, ui);
		const input = (...keys: string[]) => keys.forEach(key => view.handleInput(key));
		const down = '\x1b[B';
		input('\t', '\r', down, down, down, down, down, '\r', '\r', '\r', '\x15', '80', '\r'); // Global model
		view = await openLoopSettings(fake, ui);
		input('\t', down, '\r', '\x15', '70', '\r'); // Directory fallback
		view = await openLoopSettings(fake, ui);
		input('\t');
		const text = (width = 90) => {
			const lines = view.render(width);
			expect(lines.every(line => visibleWidth(line) <= width)).toBeTrue();
			return stripVTControlCharacters(lines.join('\n'));
		};
		expect(text()).toContain('Active: 80% · Global model override · openai/gpt-4o');
		expect(text()).toMatch(/Default threshold +70% +· +Active: 80% \(Global model override\)/);
		for (const width of [28, 42]) {
			expect(text(width)).toContain('Active: 80%');
			expect(text(width)).toContain('Global model override');
			expect(text(width)).toContain('openai/gpt-4o');
		}
		input('\r', '\r'); // Session
		expect(text()).toMatch(/Default threshold +Unset +· +Active: 80% \(Global model override\)/);
		expect(text()).toContain('Active: 80% · Global model override');
		input(down, '\r', '\x15', '80', '\r'); // even an equal Session fallback loses to the exact key
		expect(text()).toContain('Active: 80% · Global model override');
		Object.assign(ui.ctx, { model: undefined });
		await fake.fire('model_select', ui.ctx, {});
		expect(text()).toContain('Active: 80% · Session fallback');
		expect(text()).not.toContain('__default__');
		await fake.fire('session_shutdown', ui.ctx);
	});

	test('Session overrides in Loop and Models do not become durable when reloading an active loop', async () => {
		const { fake, ui } = await freshLoop();
		Object.assign(ui.ctx, { modelRegistry: { getAvailable: () => [{ provider: 'p', id: 'm', reasoning: false }] } });
		let view = await openLoopSettings(fake, ui);
		const input = (...keys: string[]) => keys.forEach(key => view.handleInput(key));
		const text = () => stripVTControlCharacters(view.render(110).join('\n'));
		input('\r', '\r'); // Session
		input('\x1b[B', '\x1b[B', '\x1b[B', '\x1b[B', '\r', '\x15', '7', '\r');
		expect(text()).toMatch(/Maximum iterations\s+7\s+·\s+In use: 7 \(Session\)/);
		expect(statusLine(ui.widgets)).toContain('iteration 1/7');
		input('\x1b[Z', '\x1b[Z', '\x1b[B', '\r', '\x1b[B', '\r');
		expect(text()).toMatch(/Investigate model\s+p\/m\s+·\s+In use: p\/m \(Session\)/);
		expect(existsSync(storePath())).toBeFalse();
		ui.branchEntries.push(...fake.entries);
		await fake.fire('session_start', ui.ctx, { reason: 'reload' });
		view = await openLoopSettings(fake, ui);
		expect(text()).toMatch(/Maximum iterations\s+Unset\s+·\s+In use: 10 \(Default\)/);
		expect(statusLine(ui.widgets)).toContain('iteration 1/10');
		input('\x1b[Z', '\x1b[Z');
		expect(text()).toMatch(/Investigate model\s+Unset\s+·\s+In use: inherit \(Default\)/);
	});

	test('settings tabs share the selected scope and display that scope’s rollover limits', async () => {
		initTheme();
		await writeStore({
			defaults: fullConfig({ rollover: { enabled: true, maxMB: 72, maxMessages: 4567 } }),
			dirs: { [dir]: { default: fullConfig() } }
		});
		const fake = createFakePi();
		extension(fake.pi as never);
		const ui = createFakeCtx(dir);
		await fake.fire('session_start', ui.ctx, { reason: 'startup' });
		const view = await openConfigUi(fake, ui);
		view.handleInput('\r'); // switch to global defaults
		view.handleInput('\x1b[Z'); // Shift+Tab wraps to Rollover
		const text = () => view.render(100).join('\n').replace(/\u001b\[[0-9;]*m/g, '');
		expect(text()).toContain('[Rollover]');
		expect(text()).toMatch(/Auto session rollover\s+enabled/);
		expect(text()).toMatch(/Session file limit \(MB\)\s+72/);
		expect(text()).toMatch(/Message limit\s+4567/);
		view.handleInput('\r');
		view.handleInput('\t');
		expect(text()).toContain('[Loop]');
		expect(text()).toMatch(/Save to\s+Session/);
		view.handleInput('\x1b[Z');
		expect(text()).toMatch(/Auto session rollover\s+Unset\s+·\s+In use: enabled \(Global\)/);
	});

	test('the config UI edits the per-mode cycle policies', async () => {
		initTheme();
		await writeFile(autoFile(), RALPH_V1);
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });
		await startLoop(fake, fakeCtx);

		const view = await openConfigUi(fake, fakeCtx);
		view.handleInput('\t'); view.handleInput('\t'); // Cycling
		view.handleInput('\x1b[B'); // past Save to
		view.handleInput('\r'); // active task policy task → budget
		await flush();

		const store = await readStore();
		expect(store.overrides!.dirs![dir]!.default).toEqual({ cycleOnTasks: 'budget' });
		expect(fake.entries.filter((entry) => entry.customType === 'ralph-loop-state').at(-1)!.data).toMatchObject({ cycleOn: 'budget' });
		expect(fakeCtx.notifications.at(-1)?.message).toContain('Ralph Directory setting saved');
	});
});

describe('ralph-loop extension (ralph_cycle tool)', () => {
	type CycleTool = {
		execute: (
			id: string,
			params: Record<string, unknown>,
			signal: unknown,
			onUpdate: unknown,
			ctx: unknown
		) => Promise<{ content: Array<{ type: string; text: string }>; details?: Record<string, unknown> }>;
	};

	const cycleTool = (fake: ReturnType<typeof createFakePi>): CycleTool => {
		const tool = fake.tools.get('ralph_cycle') as CycleTool | undefined;
		expect(tool).toBeDefined();
		return tool!;
	};

	const stateEntries = (fake: ReturnType<typeof createFakePi>) =>
		fake.entries.filter((entry) => entry.customType === 'ralph-loop-state');

	const lastState = (fake: ReturnType<typeof createFakePi>) =>
		stateEntries(fake).at(-1)!.data as Record<string, unknown>;

	// Simulate the reloaded extension instance: a fresh fake whose session
	// branch carries the state entries persisted by the pre-reload instance.
	const reloadedInstance = (
		fake: ReturnType<typeof createFakePi>,
		carriedEntries: Array<{ type: string; customType: string; data: unknown }>
	) => {
		const next = createFakePi();
		extension(next.pi as never);
		const nextCtx = createFakeCtx(dir);
		for (const entry of carriedEntries) {
			if (entry.customType === 'ralph-loop-state' || entry.customType === 'ralph-loop-config') {
				nextCtx.branchEntries.push(entry);
			}
		}
		return { fake: next, fakeCtx: nextCtx };
	};

	beforeEach(async () => {
		await writeFile(autoFile(), RALPH_V1);
	});

	test('queues a model-requested cycle with a finish-up recording prompt', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await startLoop(fake, fakeCtx);

		const result = await cycleTool(fake).execute('t', { note: 'stuck: repeating the same failing fix' }, undefined, undefined, fakeCtx.ctx);
		expect(result.content[0]!.text).toContain('Cycle queued');
		expect(result.content[0]!.text).toContain('Stop working now');

		// The recording prompt is the finish-up, carrying the note.
		const prompt = fake.userMessages.at(-1)!.text;
		expect(prompt).toContain('You requested a fresh Ralph iteration because: stuck: repeating the same failing fix');
		expect(prompt).toContain('Finish up now');

		// The cycle state is durable with the note.
		const state = lastState(fake);
		expect(state.cycleQueued).toBe(true);
		expect(state.cycleReason).toBe('model-requested');
		expect(state.cycleCheckpointing).toBe(true);
		expect(state.cycleNote).toBe('stuck: repeating the same failing fix');
		expect(statusLine(fakeCtx.widgets)).toContain('finishing');
	});

	test('a cycle from goal review checkpoints a task selected before the phase change', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await writeFile(autoFile(), '# ralph v2\nM list "Plan"\nG "Review the work" open\nT 1 Plan "Prior work"\nD 1\n');
		await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });
		await fake.commands.get('ralph')!.handler('start --goal', fakeCtx.ctx);
		const todo = fake.tools.get('ralph_todo') as { execute: (...args: unknown[]) => Promise<unknown> };
		const run = (params: Record<string, unknown>) => todo.execute('t', params, undefined, undefined, fakeCtx.ctx);
		await run({ action: 'add', category: 'Plan', title: 'Repair the inventory' });
		await run({ action: 'next' });
		expect(lastState(fake)).toMatchObject({ baseline: { phase: 're-evaluation' }, activeTaskId: 2 });

		await cycleTool(fake).execute('t', { note: 'Need context for the repair' }, undefined, undefined, fakeCtx.ctx);
		const recording = fake.userMessages.at(-1)!.text;
		expect(recording).toContain('use ralph_todo (action "checkpoint"');
		expect(recording).not.toContain('Use ralph_goal checkpoint');

		// A paused recording turn must resume with the same checkpoint target.
		const command = (args: string) => fake.commands.get('ralph')!.handler(args, fakeCtx.ctx);
		await command('pause');
		await command('resume');
		expect(fake.userMessages.at(-1)!.text).toContain('use ralph_todo (action "checkpoint"');
		await run({ action: 'checkpoint', task: '2', note: 'Fix malformed rows before verifying the inventory.' });
		await fake.fire('agent_settled', fakeCtx.ctx);
		await flush();
		expect(lastState(fake)).toMatchObject({ paused: false, iteration: 2, baseline: { phase: 'execution' } });
		expect(fake.userMessages.at(-1)!.text).toContain('Fix malformed rows before verifying the inventory.');
	});

	test('requires a note', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await startLoop(fake, fakeCtx);

		await expect(cycleTool(fake).execute('t', { note: '  ' }, undefined, undefined, fakeCtx.ctx)).rejects.toThrow(
			'A cycle note is required'
		);
	});

	test('refuses without an active loop when auto mode is off', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });

		await expect(cycleTool(fake).execute('t', { note: 'why not' }, undefined, undefined, fakeCtx.ctx)).rejects.toThrow(
			'No active Ralph loop — start one with /ralph start.'
		);
		// Nothing was persisted.
		expect(stateEntries(fake).length).toBe(0);
	});

	test('refuses when a cycle is already pending', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await startLoop(fake, fakeCtx);

		// A context-limit cycle is pending (recording turn queued).
		fakeCtx.usagePercent.value = 55;
		await fake.fire('agent_settled', fakeCtx.ctx);
		expect(lastState(fake).cycleQueued).toBe(true);

		await expect(cycleTool(fake).execute('t', { note: 'again' }, undefined, undefined, fakeCtx.ctx)).rejects.toThrow(
			'A cycle is already pending'
		);
	});

	test('refuses when a stop is requested', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await startLoop(fake, fakeCtx);

		// A non-idle stop requests a stop after the current iteration.
		fakeCtx.idle.value = false;
		await fake.commands.get('ralph')!.handler('stop', fakeCtx.ctx);
		expect(lastState(fake).stopRequested).toBe(true);

		await expect(cycleTool(fake).execute('t', { note: 'why not' }, undefined, undefined, fakeCtx.ctx)).rejects.toThrow(
			'stopping after the current iteration'
		);
	});

	test('the recording turn settles into the fresh iteration without a reload when reload is not requested', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await startLoop(fake, fakeCtx);

		await cycleTool(fake).execute('t', { note: 'stuck pattern' }, undefined, undefined, fakeCtx.ctx);

		// The recording turn settles: the fresh iteration starts directly.
		await fake.fire('agent_settled', fakeCtx.ctx);
		await flush();

		expect(fake.userMessages.some((m) => m.text === '/ralph --cycle-reload')).toBe(false);
		expect(fake.customMessages.some((m) => m.message.customType === 'ralph-loop-context-boundary')).toBe(true);
		const iteration = fake.userMessages.at(-1)!.text;
		expect(iteration).toContain('requested a fresh iteration because: stuck pattern');
		expect(iteration).toContain('do not repeat what the recorded checkpoint lists as already tried');
		// The reload flag never leaked into the fresh iteration's state.
		expect(lastState(fake).reloadRequested).toBeUndefined();
	});

	test('reload: the recording turn dispatches the internal reload and the reloaded instance continues the cycle', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await startLoop(fake, fakeCtx);

		const result = await cycleTool(fake).execute('t', { note: 'applying extension changes', reload: true }, undefined, undefined, fakeCtx.ctx);
		expect(result.content[0]!.text).toContain('extensions reload at the boundary');
		expect(lastState(fake).reloadRequested).toBe(true);

		// The recording turn settles: instead of starting the fresh iteration,
		// the extension dispatches the reload command (the session is idle at
		// settle) and leaves the durable "iteration pending" marker.
		await fake.fire('agent_settled', fakeCtx.ctx);
		const reloadMessage = fake.userMessages.at(-1)!;
		expect(reloadMessage.text).toBe('/ralph --cycle-reload');
		expect(reloadMessage.options).toEqual({ expandPromptTemplates: true });
		// No fresh iteration yet: no boundary marker, no iteration prompt.
		expect(fake.customMessages.some((m) => m.message.customType === 'ralph-loop-context-boundary')).toBe(false);
		const pending = lastState(fake);
		expect(pending.cycleQueued).toBe(true);
		expect(pending.cycleCheckpointing).toBe(false);
		expect(pending.reloadRequested).toBe(true);

		// The reloaded instance restores the state and continues the cycle
		// on the new code: compaction + boundary + fresh iteration prompt.
		const { fake: reloaded, fakeCtx: reloadedCtx } = reloadedInstance(fake, fake.entries);
		await reloaded.fire('session_start', reloadedCtx.ctx, { reason: 'reload' });
		await flush();

		expect(reloaded.customMessages.some((m) => m.message.customType === 'ralph-loop-context-boundary')).toBe(true);
		const iteration = reloaded.userMessages.at(-1)!.text;
		expect(iteration).toContain('requested a fresh iteration because: applying extension changes');
		// The reload flag was consumed by this cycle.
		expect(lastState(reloaded).reloadRequested).toBeUndefined();
		expect(statusLine(reloadedCtx.widgets)).toContain('iteration 2/10');
	});

	test('restores a pre-rename state entry (rotation* fields) on session start', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await startLoop(fake, fakeCtx);

		const result = await cycleTool(fake).execute('t', { note: 'pre-rename checkpoint', reload: true }, undefined, undefined, fakeCtx.ctx);
		expect(result.content[0]!.text).toContain('Cycle queued');

		// The recording turn settles: the durable "iteration pending" marker
		// is left with the cycle fields still set.
		await fake.fire('agent_settled', fakeCtx.ctx);
		const pending = lastState(fake);
		expect(pending.cycleQueued).toBe(true);
		expect(pending.cycleCheckpointing).toBe(false);

		// Rewrite the persisted state entry to the pre-rename field names.
		const entry = stateEntries(fake).at(-1)!;
		const { cycleOn, cycleQueued, cycleReason, cycleCheckpointing, cycleNote, ...rest } =
			entry.data as Record<string, unknown> & {
				cycleOn?: unknown;
				cycleQueued?: unknown;
				cycleReason?: unknown;
				cycleCheckpointing?: unknown;
				cycleNote?: unknown;
			};
		entry.data = {
			...rest,
			rotateOn: cycleOn,
			rotationQueued: cycleQueued,
			rotationReason: cycleReason,
			rotationCheckpointing: cycleCheckpointing,
			rotationNote: cycleNote
		};

		// The reloaded instance restores the old-format state under the new
		// names and continues the cycle.
		const { fake: reloaded, fakeCtx: reloadedCtx } = reloadedInstance(fake, fake.entries);
		await reloaded.fire('session_start', reloadedCtx.ctx, { reason: 'reload' });
		await flush();

		expect(reloaded.customMessages.some((m) => m.message.customType === 'ralph-loop-context-boundary')).toBe(true);
		expect(reloaded.userMessages.at(-1)!.text).toContain('requested a fresh iteration because: pre-rename checkpoint');
		const restored = lastState(reloaded);
		expect(restored.cycleOn).toBe(cycleOn);
		// The old field names were migrated, not re-persisted.
		expect(restored.rotateOn).toBeUndefined();
		expect(restored.rotationQueued).toBeUndefined();
		expect(restored.rotationReason).toBeUndefined();
		expect(restored.rotationCheckpointing).toBeUndefined();
		expect(restored.rotationNote).toBeUndefined();
		expect(statusLine(reloadedCtx.widgets)).toContain('iteration 2/10');
	});

	test('arms the auto loop and cycles when auto mode is on and the session backlog has open tasks', async () => {
		await writeFile(
			join(dir, '.pi', 'ralph-loop.json'),
			`${JSON.stringify({ contextThresholds: {}, dndMode: false, maxIterations: 10, autoMode: 'on' }, null, '\t')}\n`
		);
		await writeFile(autoFile(), '# ralph v2\n\nM list "General"\n\nT 1 General "Task one"\n');
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });

		// The cycle tool is pre-activated with the auto tool set.
		expect(fake.activeTools).toContain('ralph_cycle');

		const result = await cycleTool(fake).execute('t', { note: 'checkpoint before a long task' }, undefined, undefined, fakeCtx.ctx);
		expect(result.content[0]!.text).toContain('Cycle queued');

		// The auto loop is armed (session category, iteration 1) and the
		// model-requested cycle is pending on top of it.
		const state = lastState(fake);
		expect(state.enabled).toBe(true);
		expect(state.mode).toBe('auto');
		expect(state.category).toBe('General');
		expect(state.cycleQueued).toBe(true);
		expect(state.cycleReason).toBe('model-requested');
		expect(fake.userMessages.at(-1)!.text).toContain('You requested a fresh Ralph iteration because: checkpoint before a long task');
	});

	test('arms the auto loop even when the session backlog has no open tasks: the note carries the reason', async () => {
		await writeFile(
			join(dir, '.pi', 'ralph-loop.json'),
			`${JSON.stringify({ contextThresholds: {}, dndMode: false, maxIterations: 10, autoMode: 'on' }, null, '\t')}\n`
		);
		// No session backlog at all: the cycle note is what the fresh
		// iteration moves on.
		await rm(autoFile(), { force: true });
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });

		const result = await cycleTool(fake).execute('t', { note: 'verify the new extension' }, undefined, undefined, fakeCtx.ctx);
		expect(result.content[0]!.text).toContain('Cycle queued');

		const state = lastState(fake);
		expect(state.enabled).toBe(true);
		expect(state.mode).toBe('auto');
		expect(state.cycleQueued).toBe(true);
		expect(state.cycleReason).toBe('model-requested');
		expect(fake.userMessages.at(-1)!.text).toContain('You requested a fresh Ralph iteration because: verify the new extension');
	});

	test('self-heals when the reload dispatch is a no-op: the next settle continues the cycle', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await startLoop(fake, fakeCtx);

		await cycleTool(fake).execute('t', { note: 'applying extension changes', reload: true }, undefined, undefined, fakeCtx.ctx);

		// The recording turn settles: the reload is dispatched (a no-op in a bare
		// SDK session without a bound reload action) and the durable marker stays.
		await fake.fire('agent_settled', fakeCtx.ctx);
		expect(fake.userMessages.at(-1)?.text).toBe('/ralph --cycle-reload');
		expect(lastState(fake).cycleQueued).toBe(true);
		expect(lastState(fake).cycleCheckpointing).toBe(false);

		// No reloaded session_start arrives. The next settle sees the
		// "iteration pending" state and continues the cycle on the current
		// code instead of stalling.
		await fake.fire('agent_settled', fakeCtx.ctx);
		await flush();

		expect(fake.customMessages.some((m) => m.message.customType === 'ralph-loop-context-boundary')).toBe(true);
		expect(fake.userMessages.at(-1)?.text).toContain('requested a fresh iteration because: applying extension changes');
		expect(lastState(fake).reloadRequested).toBeUndefined();
	});

	test('a stop clears the pending reload flag', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await startLoop(fake, fakeCtx);

		await cycleTool(fake).execute('t', { note: 'applying extension changes', reload: true }, undefined, undefined, fakeCtx.ctx);
		expect(lastState(fake).reloadRequested).toBe(true);

		// A force stop drops the pending cycle and its reload.
		await fake.commands.get('ralph')!.handler('stop --force', fakeCtx.ctx);
		const state = lastState(fake);
		expect(state.enabled).toBe(false);
		expect(state.reloadRequested).toBeUndefined();
	});

	test('manual reload is removed and the internal handoff only reloads after cycle recording', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await fake.fire('session_start', fakeCtx.ctx, { reason: 'startup' });

		let reloads = 0;
		(fakeCtx.ctx as { reload?: () => Promise<void> }).reload = async () => {
			reloads += 1;
		};
		const ralph = fake.commands.get('ralph')!;
		await ralph.handler('reload', fakeCtx.ctx);
		expect(fakeCtx.notifications.at(-1)?.message).toContain('/reload');
		expect(fakeCtx.customFactories).toHaveLength(0);
		await ralph.handler('--cycle-reload', fakeCtx.ctx);
		await startLoop(fake, fakeCtx);
		await cycleTool(fake).execute('t', { note: 'apply changes', reload: true }, undefined, undefined, fakeCtx.ctx);
		await ralph.handler('--cycle-reload', fakeCtx.ctx);
		expect(reloads).toBe(0);
		await fake.fire('agent_settled', fakeCtx.ctx);
		await ralph.handler('reload', fakeCtx.ctx);
		expect(reloads).toBe(0);
		await ralph.handler('--cycle-reload', fakeCtx.ctx);
		expect(reloads).toBe(1);
	});

	test('the status shows the model-requested finish-up phase', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);
		await startLoop(fake, fakeCtx);

		await cycleTool(fake).execute('t', { note: 'stuck pattern' }, undefined, undefined, fakeCtx.ctx);
		expect(statusLine(fakeCtx.widgets)).toContain('finishing');

		// /ralph status names the phase.
		await fake.commands.get('ralph')!.handler('status', fakeCtx.ctx);
		expect(fakeCtx.notifications.at(-1)?.message).toContain('finishing up before the requested fresh iteration');
	});
});

describe('ralph-loop extension (finish-up watchdog)', () => {
	beforeEach(async () => {
		await writeFile(autoFile(), RALPH_V1);
	});

	/** Fire count non-ralph tool calls (work) at the end of the current run. */
	const workCalls = async (fake: ReturnType<typeof createFakePi>, fakeCtx: FakeCtx, count: number) => {
		for (let i = 0; i < count; i++) {
			await fake.fire('tool_execution_end', fakeCtx.ctx, { toolName: 'bash' });
		}
	};

	/** Start the loop and steer the finish-up into the running turn at the context budget. */
	const steerFinishUp = async (fake: ReturnType<typeof createFakePi>, fakeCtx: FakeCtx) => {
		await startLoop(fake, fakeCtx);
		// The long turn that crosses the budget is a live run (its own abort
		// signal, like pi's per-run signal).
		fakeCtx.newRun();
		await fake.fire('agent_start', fakeCtx.ctx);
		fakeCtx.usagePercent.value = 55;
		await fake.fire('message_update', fakeCtx.ctx);
		expect(fake.userMessages.at(-1)?.text).toContain('Finish up now');
		expect(fake.userMessages.at(-1)?.options).toEqual({ triggerTurn: true, deliverAs: 'steer' });
	};

	test('only delivery opens each watchdog phase, not sibling tools, agent starts or quoted instructions', async () => {
		const fake = createFakePi({ autoDeliver: false });
		extension(fake.pi as never);
		const ui = createFakeCtx(dir);
		await steerFinishUp(fake, ui);
		const recording = fake.customMessages.at(-1)!.message;
		expect(recording.customType).toBe('ralph-loop-recording');
		const deliver = (message: FakeCustomMessage['message']) =>
			fake.fire('message_end', ui.ctx, { message: { role: 'custom', ...message } });
		await fake.fire('agent_start', ui.ctx);
		await fake.fire('message_end', ui.ctx, { message: { role: 'user', content: recording.content } });
		await deliver({ ...recording, details: 'stale' });
		await workCalls(fake, ui, 9);
		expect(fake.customMessages).toHaveLength(1);
		expect(ui.abortCalls.value).toBe(0);

		await deliver(recording);
		await workCalls(fake, ui, 5);
		expect(fake.customMessages).toHaveLength(1);
		await fake.fire('agent_start', ui.ctx);
		await workCalls(fake, ui, 4); // the sixth call and three more siblings
		expect(fake.customMessages).toHaveLength(2);
		const reminder = fake.customMessages.at(-1)!.message;
		expect(reminder.customType).toBe('ralph-loop-reminder');
		expect(reminder.content).toContain('6 work tool calls');
		expect(ui.abortCalls.value).toBe(0);
		await deliver(reminder);
		await workCalls(fake, ui, 1);
		expect(ui.abortCalls.value).toBe(1);
	});

	test('a queued resume leaves human type-ahead alone and does not duplicate the pending recording', async () => {
		const fake = createFakePi({ autoDeliver: false });
		extension(fake.pi as never);
		const ui = createFakeCtx(dir);
		await steerFinishUp(fake, ui);
		ui.idle.value = false;
		await fake.commands.get('ralph')!.handler('pause', ui.ctx);
		expect(lastState(fake).paused).toBe(true);
		const input = await fake.fire('input', ui.ctx, {
			text: 'Remember the integration tests', source: 'interactive', streamingBehavior: 'followUp'
		});
		expect(input).toBeUndefined();
		expect(lastState(fake).paused).toBe(false);
		expect(fake.customMessages).toHaveLength(1);
	});

	test('work calls within the allowance after the mid-turn steer do not remind', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);

		await steerFinishUp(fake, fakeCtx);
		const steered = fake.userMessages.length;

		// The allowance (finishUpWorkToolLimit default 6) covers the commit
		// and status checks a compliant finish-up makes: no reminder, no
		// abort.
		await workCalls(fake, fakeCtx, 5);
		expect(fake.userMessages.length).toBe(steered);
		expect(fakeCtx.abortCalls.value).toBe(0);
		expect(statusLine(fakeCtx.widgets)).toContain('finishing');
	});

	test('the exhausted allowance sends one reminder steer and no second one', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);

		await steerFinishUp(fake, fakeCtx);
		const steered = fake.userMessages.length;

		// The allowance (6) is exhausted on the 6th work call: one reminder
		// steer with the work-call count since the finish-up, plus an info
		// notification.
		await workCalls(fake, fakeCtx, 6);
		const reminder = fake.userMessages.at(-1)!;
		expect(reminder.text).toContain('Reminder: the finish-up instruction is still pending');
		expect(reminder.text).toContain('6 work tool calls');
		expect(reminder.options).toEqual({ triggerTurn: true, deliverAs: 'steer' });
		expect(fakeCtx.notifications.at(-1)?.message).toContain('queued a reminder to stop and record the state');

		// No further work calls for now: a second reminder must not be sent
		// (the next work call enforces — covered by the abort test).
		expect(fake.userMessages.length).toBe(steered + 1);
	});

	test('a work call after the reminder aborts the run, and the settle re-delivers the recording prompt without pausing', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);

		await steerFinishUp(fake, fakeCtx);
		const before = fake.userMessages.length;

		await workCalls(fake, fakeCtx, 6); // allowance exhausted: reminder steer
		await workCalls(fake, fakeCtx, 1); // enforcement abort
		expect(fakeCtx.abortCalls.value).toBe(1);
		expect(fakeCtx.notifications.at(-1)?.message).toContain(
			'aborting the turn and recording progress in a fresh recording turn'
		);
		// The recording prompt is NOT re-queued with the abort: the abort
		// suppresses pi's queued continuations (user-Escape semantics), so
		// the settle delivers it.
		expect(fake.userMessages.length).toBe(before + 1);

		// The aborted run settles: the loop must not pause — the recording
		// prompt is delivered as a fresh run and the loop keeps cycling.
		await fake.fire('message_end', fakeCtx.ctx, { message: { role: 'assistant', stopReason: 'aborted' } });
		await fake.fire('agent_settled', fakeCtx.ctx);
		await flush();

		const reDelivered = fake.userMessages.at(-1)!;
		expect(reDelivered.text).toContain('Finish up now');
		expect(reDelivered.options).toEqual({ triggerTurn: true, deliverAs: 'followUp' });
		// The recording turn is live: the context-limit cycle renders its
		// state word as 'finishing' ('recording' is the task-completion and
		// plan words).
		expect(statusLine(fakeCtx.widgets)).toContain('finishing');
		expect(statusLine(fakeCtx.widgets)).not.toContain('paused');
	});

	test('ralph tools never count against the allowance', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);

		await steerFinishUp(fake, fakeCtx);
		const steered = fake.userMessages.length;

		// A compliant finish-up calls ralph_todo (and other ralph tools) as
		// many times as it needs: none of them advances the watchdog.
		for (let i = 0; i < 10; i++) {
			await fake.fire('tool_execution_end', fakeCtx.ctx, { toolName: 'ralph_todo' });
			await fake.fire('tool_execution_end', fakeCtx.ctx, { toolName: 'ralph_delegate' });
		}
		expect(fake.userMessages.length).toBe(steered);
		expect(fakeCtx.abortCalls.value).toBe(0);
	});

	test('the watchdog is silent outside a recording turn', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);

		await startLoop(fake, fakeCtx);
		const iteration = fake.userMessages.length;

		// A normal iteration works tool after tool: no cycle is queued, so
		// the watchdog must not remind or abort.
		await workCalls(fake, fakeCtx, 20);
		expect(fake.userMessages.length).toBe(iteration);
		expect(fakeCtx.abortCalls.value).toBe(0);
	});

	test('the watchdog respects a user Escape during the recording turn', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);

		await steerFinishUp(fake, fakeCtx);
		const steered = fake.userMessages.length;

		// The user presses Escape while the model keeps working: the run's
		// abort signal fires, and the watchdog must not add its own reminder
		// or enforcement abort to the dying run — the settle pauses the loop
		// like any user abort.
		await workCalls(fake, fakeCtx, 6); // reminder steer
		fakeCtx.abortRun();
		await workCalls(fake, fakeCtx, 1);
		expect(fakeCtx.abortCalls.value).toBe(0);
		expect(fake.userMessages.length).toBe(steered + 1);

		await fake.fire('message_end', fakeCtx.ctx, { message: { role: 'assistant', stopReason: 'aborted' } });
		await fake.fire('agent_settled', fakeCtx.ctx);
		await flush();

		expect(fake.userMessages.length).toBe(steered + 1);
		expect(statusLine(fakeCtx.widgets)).toContain('paused');
	});

	test('a no-work recording turn disarms the watchdog: no phantom reminder or abort in the next cycle', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);

		await steerFinishUp(fake, fakeCtx);

		// A compliant finish-up records only with ralph tools: the allowance
		// is never consumed. The run settles; the cycle is consumed and the
		// fresh iteration starts.
		for (let i = 0; i < 3; i++) {
			await fake.fire('tool_execution_end', fakeCtx.ctx, { toolName: 'ralph_todo' });
		}
		await fake.fire('message_end', fakeCtx.ctx, { message: { role: 'assistant', stopReason: 'stop' } });
		fakeCtx.usagePercent.value = 10;
		await fake.fire('agent_settled', fakeCtx.ctx);
		await flush();
		expect(statusLine(fakeCtx.widgets)).toContain('iteration 2/10');

		// The next task works, asks a decision, and settles over budget while
		// blocked: the finish-up cycle is queued with its recording deferred
		// (no prompt — the decision discussion is live).
		fakeCtx.newRun();
		await fake.fire('agent_start', fakeCtx.ctx);
		const ask = fake.tools.get('ralph_request_decision') as { execute: (id: string, p: unknown, s?: unknown, u?: unknown, c?: unknown) => Promise<unknown> };
		await ask.execute('t', { question: 'A or B?' }, undefined, undefined, fakeCtx.ctx);
		fakeCtx.usagePercent.value = 55;
		await fake.fire('agent_settled', fakeCtx.ctx);
		await flush();
		expect(statusLine(fakeCtx.widgets)).toContain('waiting');

		// The user answers; the model keeps working in the fresh run. The
		// stale allowance must not remind or abort: no finish-up instruction
		// was ever delivered to this run (session 01a26c0c: the phantom
		// reminder, then the enforcement abort of a legitimate commit step).
		const before = fake.userMessages.length;
		fakeCtx.newRun();
		await fake.fire('agent_start', fakeCtx.ctx);
		await workCalls(fake, fakeCtx, 20);
		expect(fake.userMessages.length).toBe(before);
		expect(fakeCtx.abortCalls.value).toBe(0);
	});

	test('a finish-up enforcement abort while blocked defers the recording to the resolve, instead of dropping it', async () => {
		const fake = createFakePi();
		extension(fake.pi as never);
		const fakeCtx = createFakeCtx(dir);

		await steerFinishUp(fake, fakeCtx);

		// The model asks a new decision before recording: blockLoop drops the
		// queued cycle (a new decision supersedes the mid-turn intercept).
		const ask = fake.tools.get('ralph_request_decision') as { execute: (id: string, p: unknown, s?: unknown, u?: unknown, c?: unknown) => Promise<unknown> };
		await ask.execute('t', { question: 'A or B?' }, undefined, undefined, fakeCtx.ctx);

		// The blocked settle over budget re-queues the finish-up, deferred
		// (no prompt — the decision discussion is live).
		fakeCtx.usagePercent.value = 55;
		await fake.fire('agent_settled', fakeCtx.ctx);
		await flush();
		expect(statusLine(fakeCtx.widgets)).toContain('waiting');

		// The user answers; the model keeps working in the fresh run without
		// resolving the decision. The finish-up the model saw before asking
		// the question still binds it: the allowance exhausts (reminder
		// steer), then one further work call enforces the abort.
		const before = fake.userMessages.length;
		fakeCtx.newRun();
		await fake.fire('agent_start', fakeCtx.ctx);
		await workCalls(fake, fakeCtx, 6);
		await workCalls(fake, fakeCtx, 1);
		expect(fakeCtx.abortCalls.value).toBe(1);

		// The aborted run settles while still blocked: the lost recording
		// prompt must be deferred to the resolve, not dropped — dropping it
		// leaves the loop dead with a queued cycle and a pending decision.
		await fake.fire('message_end', fakeCtx.ctx, { message: { role: 'assistant', stopReason: 'aborted' } });
		await fake.fire('agent_settled', fakeCtx.ctx);
		await flush();
		expect(fake.userMessages.length).toBe(before + 1); // no re-delivery yet
		expect(statusLine(fakeCtx.widgets)).toContain('waiting');

		// The resolve steers the recording in, like the normal deferred path.
		const resolve = fake.tools.get('ralph_resolve_decision') as typeof ask;
		await resolve.execute('t', { resolution: 'A' }, undefined, undefined, fakeCtx.ctx);
		expect(fake.userMessages.at(-1)?.text).toContain('Finish up now');
		expect(fake.userMessages.at(-1)?.options).toEqual({ triggerTurn: true, deliverAs: 'steer' });
	});
});
