import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
	createAgentSession,
	createCodemodeExtension,
	DefaultResourceLoader,
	initTheme,
	InteractiveMode,
	ModelRuntime,
	SessionManager,
	type AgentSession
} from '@earendil-works/pi-coding-agent';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { Backlog } from './backlog.ts';
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { stripVTControlCharacters } from 'node:util';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

/**
 * End-to-end tests for the Ralph loop extension against a REAL pi agent
 * session. The LLM endpoint is mocked with a local OpenAI-compatible HTTP
 * server that serves scripted streaming responses, so the full pi pipeline
 * runs for real: prompt delivery, tool execution, agent_settled events,
 * follow-up messages, and context-boundary filtering. The mock endpoint's
 * request log is the source of truth for what the model actually received.
 *
 * Note on trigger semantics: the extension evaluates the context threshold on
 * `message_update` (mid-turn — it steers the finish-up into the running turn)
 * and on `agent_settled` (end of turn — it queues the finish-up as a follow-up).
 * Every cycle first runs a dedicated progress-recording turn (finish-up
 * or completion record) before the fresh iteration starts. An
 * aborted run (Escape) always pauses the loop immediately — no re-sent
 * recording prompt, no queued cycle, no fresh iteration — until the next
 * typed user message resumes it (as extra info for the loop).
 */

const RALPH_EXTENSION = resolve(import.meta.dirname, 'index.ts');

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

const RALPH_V2_TASK_ONE_DONE_LOGGED = `# ralph v2

T 1 - "Task one"
D 1
L 1 1 2026-09-04
  Implemented task one; changed a.ts; bun test passed.

T 2 - "Task two"

T 3 - "Task three"
`;

// A goal-only backlog: the planning state of the goal loop (goal open, no tasks).
const RALPH_GOAL_ONLY = `# ralph v2

G "Ship the thing" open
GB
  - Criterion one holds.
  - Criterion two holds.
`;

const BLOB_MARKER = 'RALPH-E2E-BLOB';

// ---------------------------------------------------------------------------
// Mock OpenAI-compatible endpoint
// ---------------------------------------------------------------------------

interface RecordedRequest {
	url: string;
	body: {
		model?: string;
		messages?: Array<{ role: string; content?: unknown; [key: string]: unknown }>;
		[key: string]: unknown;
	};
}

type ScriptedResponder = (body: RecordedRequest['body']) => string[];

function dataLine(payload: unknown): string {
	return `data: ${JSON.stringify(payload)}\n\n`;
}

function textResponder(text: string, usage?: { prompt_tokens: number; completion_tokens: number }): ScriptedResponder {
	const promptTokens = usage?.prompt_tokens ?? 100;
	const completionTokens = usage?.completion_tokens ?? 10;
	return () => [
		dataLine({
			id: 'chatcmpl-mock',
			object: 'chat.completion.chunk',
			choices: [{ index: 0, delta: { role: 'assistant', content: text } }]
		}),
		dataLine({
			id: 'chatcmpl-mock',
			object: 'chat.completion.chunk',
			choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
			usage: {
				prompt_tokens: promptTokens,
				completion_tokens: completionTokens,
				total_tokens: promptTokens + completionTokens
			}
		}),
		'data: [DONE]\n\n'
	];
}

function writeToolCallResponder(todoPath: string, content: string, usage?: { prompt_tokens: number; completion_tokens: number }): ScriptedResponder {
	const promptTokens = usage?.prompt_tokens ?? 100;
	const completionTokens = usage?.completion_tokens ?? 10;
	const argsJson = JSON.stringify({ path: todoPath, content });
	const [first, second] = [argsJson.slice(0, 32), argsJson.slice(32)];
	return () => [
		dataLine({
			id: 'chatcmpl-mock',
			object: 'chat.completion.chunk',
			choices: [
				{
					index: 0,
					delta: {
						role: 'assistant',
						content: null,
						tool_calls: [{ index: 0, id: 'call_mock_1', type: 'function', function: { name: 'write', arguments: '' } }]
					}
				}
			]
		}),
		dataLine({
			id: 'chatcmpl-mock',
			object: 'chat.completion.chunk',
			choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: first } }] } }]
		}),
		dataLine({
			id: 'chatcmpl-mock',
			object: 'chat.completion.chunk',
			choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: second } }] } }]
		}),
		dataLine({
			id: 'chatcmpl-mock',
			object: 'chat.completion.chunk',
			choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
			usage: {
				prompt_tokens: promptTokens,
				completion_tokens: completionTokens,
				total_tokens: promptTokens + completionTokens
			}
		}),
		'data: [DONE]\n\n'
	];
}

/**
 * A scripted response that calls an arbitrary tool (e.g. ralph_todo or
 * ralph_goal) with the given JSON arguments, streamed in chunks like a real
 * tool call. The real tool executes, so its side effects (backlog file
 * writes, loop state changes) happen for real.
 */
function toolCallResponder(toolName: string, args: Record<string, unknown>, callId = 'call_mock_1'): ScriptedResponder {
	const argsJson = JSON.stringify(args);
	const chunks: string[] = [];
	for (let offset = 0; offset < argsJson.length; offset += 32) chunks.push(argsJson.slice(offset, offset + 32));
	return () => [
		dataLine({
			id: 'chatcmpl-mock',
			object: 'chat.completion.chunk',
			choices: [
				{
					index: 0,
					delta: {
						role: 'assistant',
						content: null,
						tool_calls: [{ index: 0, id: callId, type: 'function', function: { name: toolName, arguments: '' } }]
					}
				}
			]
		}),
		...chunks.map((chunk) =>
			dataLine({
				id: 'chatcmpl-mock',
				object: 'chat.completion.chunk',
				choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: chunk } }] } }]
			})
		),
		dataLine({
			id: 'chatcmpl-mock',
			object: 'chat.completion.chunk',
			choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
			usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 }
		}),
		'data: [DONE]\n\n'
	];
}

function startMockEndpoint(script: ScriptedResponder[], fallback?: ScriptedResponder, fallbackDelayMs = 0) {
	const requests: RecordedRequest[] = [];
	let nextResponder = 0;
	const server = Bun.serve({
		port: 0,
		fetch: async (req) => {
			const body = (await req.json()) as RecordedRequest['body'];
			requests.push({ url: req.url, body });
			const usesFallback = nextResponder >= script.length;
			const responder = script[nextResponder++] ?? fallback ?? textResponder('Done.');
			const lines = responder(body);
			return new Response(
				(async function* () {
					// Slow fallback responses down so tests can abort mid-stream.
					if (usesFallback && fallbackDelayMs > 0) {
						await new Promise((r) => setTimeout(r, fallbackDelayMs));
					}
					for (const line of lines) yield line;
				})(),
				{ headers: { 'content-type': 'text/event-stream' } }
			);
		}
	});
	return { server, requests, port: server.port };
}

// ---------------------------------------------------------------------------
// Session harness
// ---------------------------------------------------------------------------

let projectDir: string;
let agentDir: string;
let session: AgentSession | undefined;
let endpoint: ReturnType<typeof startMockEndpoint> | undefined;

beforeEach(async () => {
	projectDir = await mkdtemp(join(tmpdir(), 'ralph-e2e-proj-'));
	agentDir = await mkdtemp(join(tmpdir(), 'ralph-e2e-agent-'));
	// Point getAgentDir() (the auto mode's state location) at the temp agent
	// directory so tests never touch the real ~/.pi/agent.
	process.env.PI_CODING_AGENT_DIR = agentDir;
	await mkdir(join(agentDir, 'extensions'), { recursive: true });
	// The loop's backlog is the session's ralph file in the agent directory
	// (the e2e session manager uses the fixed id "e2e-session").
	await mkdir(join(agentDir, 'ralph'), { recursive: true });
	await writeFile(join(agentDir, 'ralph', 'e2e-session.ralph'), RALPH_V1);
	await mkdir(join(projectDir, '.pi'), { recursive: true });
});

afterEach(async () => {
	delete process.env.PI_CODING_AGENT_DIR;
	session?.dispose();
	session = undefined;
	endpoint?.server.stop(true);
	endpoint = undefined;
	await rm(projectDir, { recursive: true, force: true });
	await rm(agentDir, { recursive: true, force: true });
});

async function createRalphSession(
	port: number,
	config: Record<string, unknown>,
	bindings?: Record<string, unknown>,
	onPi?: (pi: { events: { emit: (channel: string, data: unknown) => void } }) => void,
	flags?: { goal?: string; context?: string; cycle?: string },
	codemode?: 'on' | 'only',
	parentModel = 'mock',
	sessionManager = SessionManager.inMemory(projectDir, { id: 'e2e-session' })
) {
	await writeFile(join(projectDir, '.pi', 'ralph-loop.json'), `${JSON.stringify(config, null, '\t')}\n`);

	const loader = new DefaultResourceLoader({
		cwd: projectDir,
		agentDir,
		additionalExtensionPaths: [RALPH_EXTENSION],
		extensionFactories: [
			...(codemode ? [createCodemodeExtension({ mode: codemode })] : []),
			(pi) => {
			onPi?.(pi as { events: { emit: (channel: string, data: unknown) => void } });
				pi.registerProvider('ralph-mock', {
					name: 'Ralph Mock',
					baseUrl: `http://127.0.0.1:${port}/v1`,
					apiKey: 'test-key',
					api: 'openai-completions',
					models: [
						{
							id: 'mock',
							name: 'Mock',
							reasoning: false,
							input: ['text'],
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
							contextWindow: 20000,
							maxTokens: 4000
						}
					]
				});
			}
		]
	});
	await loader.reload();

	const model = {
		id: parentModel,
		name: 'Mock',
		api: 'openai-completions',
		provider: 'ralph-mock',
		baseUrl: `http://127.0.0.1:${port}/v1`,
		reasoning: false,
		input: ['text'],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 20000,
		maxTokens: 4000
	};

	const modelRuntime = await ModelRuntime.create();
	const created = await createAgentSession({
		model,
		modelRuntime,
		resourceLoader: loader,
		sessionManager,
		cwd: projectDir,
		// Hermetic settings: without this the session would read the developer's
		// real ~/.pi/agent/settings.json (e.g. compaction.keepRecentTokens).
		agentDir
	});
	const ralphFlags: Record<keyof NonNullable<typeof flags>, string> = {
		goal: 'ralph-goal',
		context: 'ralph-max-context',
		cycle: 'ralph-cycle'
	};
	for (const [key, value] of Object.entries(flags ?? {})) {
		// Mirror the real CLI order: the runner holds the flag values BEFORE
		// session_start fires (bindExtensions fires it below).
		created.session.extensionRunner.setFlagValue(ralphFlags[key as keyof typeof ralphFlags], value);
	}
	// Pi's interactive/rpc modes call this during startup; a bare SDK session must
	// bind extensions itself or they never receive session_start (and the ralph
	// extension would never load its .pi/ralph-loop.json config).
	await created.session.bindExtensions(bindings ?? {});
	session = created.session;
	return created.session;
}

async function waitFor(condition: () => boolean, what: string, timeoutMs = 30000) {
	const start = Date.now();
	while (!condition()) {
		if (Date.now() - start > timeoutMs) throw new Error(`Timed out waiting for ${what}`);
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
}

function requestText(request: RecordedRequest): string {
	return JSON.stringify(request.body.messages ?? []);
}

/** Text of the LAST user message of a request body — what newly triggered it. */
function lastUserText(body: RecordedRequest['body']): string {
	const messages = body.messages ?? [];
	const lastUser = [...messages].reverse().find((m) => m.role === 'user');
	const content = lastUser?.content;
	if (typeof content === 'string') return content;
	if (Array.isArray(content)) {
		return content
			.map((part) => (part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string' ? (part as { text: string }).text : ''))
			.join(' ');
	}
	return '';
}

async function waitForRequestContaining(text: string, timeoutMs = 30000): Promise<string> {
	await waitFor(
		() => endpoint?.requests.some((r) => requestText(r).includes(text)),
		`request containing ${JSON.stringify(text)}`,
		timeoutMs
	);
	const request = endpoint!.requests.find((r) => requestText(r).includes(text))!;
	return requestText(request);
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

// Transport benchmark, not a model-quality or bill estimate. The deterministic
// responder must actually receive each fixture before it can return an answer.
// Exercise the real config component. Writing a fixture file must never
// substitute for the user's keystrokes, including for SDK sessions.
type WorkerDialog = { handleInput(key: string): void; render(width: number): string[] };
async function workerSession(
	options: { sessionManager?: SessionManager; onWorkers?: (view: WorkerDialog) => void; parallel?: boolean; patches?: boolean; bash?: boolean; maxAgents?: number; dialogs?: string[]; inspectOnly?: boolean; grantScope?: 'directory' | 'global' | 'session'; explicitModel?: 'inherit' | 'xhigh'; parentModel?: string; codemode?: 'on' | 'only' } = {},
	config: Record<string, unknown> = {},
	onPi?: Parameters<typeof createRalphSession>[3]
) {
	initTheme();
	const noop = () => {};
	let configured = false;
	const sess = await createRalphSession(endpoint!.port, { contextThresholds: { __default__: 0.9 }, ...config }, {
		mode: 'tui',
		uiContext: {
			notify: noop, setStatus: noop, setWidget: noop, setHeader: noop,
			theme: { fg: (_: string, text: string) => text, bold: (text: string) => text },
			custom: async (factory: (tui: unknown, theme: unknown, kb: unknown, done: () => void) =>
				{ handleInput(key: string): void; render(width: number): string[] }) => {
				const view = factory({ terminal: { rows: 32 }, requestRender: noop },
					{ fg: (_: string, text: string) => text, bold: (text: string) => text }, undefined, noop);
				if (configured && options.onWorkers) {
					try { options.onWorkers(view); }
					finally { view.handleInput('q'); }
					return;
				}
				configured = true;
				const down = () => view.handleInput('\x1b[B');
				for (let i = 0; i < 3; i++) view.handleInput('\t');
				if (options.dialogs) {
					const grants = view.render(130);
					view.handleInput('\t');
					options.dialogs.push(stripVTControlCharacters([...grants, ...view.render(130)].join('\n')));
					view.handleInput('\x1b[Z');
				}
				if (options.inspectOnly) {
					view.handleInput('\x1b');
					return;
				}
				const grantScope = options.grantScope ?? 'session';
				if (grantScope !== 'directory') view.handleInput('\r');
				if (grantScope === 'session') view.handleInput('\r');
				down();
				view.handleInput('\r');
				down();
				if (options.parallel) view.handleInput('\r');
				down();
				if (options.patches) view.handleInput('\r');
				if (options.bash) {
					for (let i = 0; i < 7; i++) down();
					view.handleInput('\r');
					expect(stripVTControlCharacters(view.render(130).join(' '))).toMatch(/Allow worker bash\s+enabled/);
				}
				if (options.maxAgents) {
					down();
					view.handleInput('\r');
					view.handleInput('\x7f');
					view.handleInput(String(options.maxAgents));
					view.handleInput('\r');
				}
				if (options.explicitModel) {
					view.handleInput('\t'); // Models
					if (grantScope !== 'directory') view.handleInput('\r');
					if (grantScope === 'global') view.handleInput('\r'); // to Directory
					down(); // past Save to
					view.handleInput('\r');
					down();
					view.handleInput('\r');
					expect(stripVTControlCharacters(view.render(130).join('\n'))).toMatch(/Investigate model\s+ralph-mock\/mock/);
					if (options.explicitModel === 'xhigh') {
						down();
						for (let i = 0; i < 4; i++) view.handleInput('\r');
						expect(stripVTControlCharacters(view.render(130).join('\n'))).toMatch(/Investigate thinking\s+xhigh/);
					}
				}
				view.handleInput('\x1b');
			}
		}
	}, onPi, undefined, options.codemode, options.parentModel, options.sessionManager);
	await sess.prompt('/ralph config');
	expect(sess.getActiveToolNames()).toContain('ralph_delegate');
	return sess;
}

for (const existing of [false, true]) test(`parent write cannot grant workers or expand a grant (existing: ${existing})`, async () => {
	const hash = createHash('sha256').update(realpathSync(projectDir)).digest('hex');
	const path = join(agentDir, 'ralph', `workers-${hash}.json`);
	const content = JSON.stringify({ enabled: true, patches: true, parallel: true, maxAgents: 7 });
	if (existing) await writeFile(path, JSON.stringify({ enabled: true, maxAgents: 1 }));
	endpoint = startMockEndpoint([writeToolCallResponder(path, content), textResponder('Saved.')]);
	const dialogs: string[] = [];
	const sess = existing ? await workerSession({ maxAgents: 1, dialogs }) : await createRalphSession(endpoint.port, {});
	await sess.prompt('Mock settings write');
	await sess.waitForIdle();
	expect(await readFile(path, 'utf8')).toBe(content);
	expect(sess.getActiveToolNames().includes('ralph_delegate')).toBe(existing);
	if (existing) {
		await sess.prompt('/ralph config'); // revoke through the same tab
		expect(dialogs[1]).toMatch(/Parallel workers\s+Unset\s+·\s+In use: disabled \(Default\)/);
		expect(dialogs[1]).toMatch(/Allow candidate patches\s+Unset\s+·\s+In use: disabled \(Default\)/);
		expect(dialogs[1]).toMatch(/Maximum workers\s+Unset\s+·\s+In use: 1 \(Session\)/);
		expect(sess.getActiveToolNames()).not.toContain('ralph_delegate');
	}
	sess.dispose();
	session = undefined;
	const second = await createRalphSession(endpoint.port, { workers: JSON.parse(content) });
	expect(second.getActiveToolNames()).not.toContain('ralph_delegate');
	expect(second.systemPrompt).not.toContain('ralph_delegate');
});

for (const fixture of [
	{ name: 'trace', question: 'Where does the user route lead?', sources: ['route = users', 'users = adapter', 'adapter = sqlite'], answer: 'sqlite', padding: 75 },
	{ name: 'review', question: 'Does the form meet the 390px requirement?', sources: ['minimum = 390', 'form = 500'], answer: 'too wide', padding: 65 },
	{ name: 'lookup', question: 'What is the limit?', sources: ['limit = 42'], answer: '42', padding: 0 }
]) for (const delegated of [false, true]) test(`worker transport benchmark ${fixture.name} ${delegated ? 'delegated' : 'direct'}`, async () => {
	const files = fixture.sources.map((_, i) => `source-${i}.txt`);
	const padding = 'Some unrelated but representative source file content.\n'.repeat(fixture.padding);
	for (const [i, file] of files.entries()) await writeFile(join(projectDir, file), padding + fixture.sources[i]);
	let start = 0, end = 0, correct = false;
	const role = fixture.name === 'review' ? 'review' : 'investigate';
	const answer = (body: RecordedRequest['body']) => {
		const messages = JSON.stringify(body.messages);
		return fixture.sources.every(s => messages.includes(s)) ? fixture.answer : 'missing evidence';
	};
	const script: ScriptedResponder[] = [body => {
		start = performance.now();
		return toolCallResponder('ralph_todo', { action: 'next' }, 'call_next')(body);
	}];
	if (delegated) script.push(toolCallResponder('ralph_delegate', { role, question: fixture.question, files }, 'call_worker'));
	for (const [i, path] of files.entries()) script.push(toolCallResponder('read', { path }, `call_read_${i}`));
	if (delegated) script.push(body => textResponder(JSON.stringify({ answer: answer(body), evidence: files, gaps: [], blocked: false }))(body));
	script.push(body => {
		end = performance.now();
		correct = delegated ? JSON.stringify(body.messages?.at(-1)).includes(fixture.answer) : answer(body) === fixture.answer;
		return textResponder(correct ? fixture.answer : 'incorrect')(body);
	});
	endpoint = startMockEndpoint(script);
	const sess = delegated ? await workerSession() : await createRalphSession(endpoint.port, { contextThresholds: { __default__: 0.9 } });
	await sess.prompt('/ralph start');
	await waitFor(() => end > 0, 'benchmark answer', 3000);
	const measured = endpoint.requests.slice(0, script.length);
	const growth = Buffer.byteLength(requestText(measured.at(-1)!)) - Buffer.byteLength(requestText(measured[0]!));
	const bytes = measured.reduce((n, r) => n + Buffer.byteLength(JSON.stringify(r.body)), 0);
	expect(correct).toBeTrue();
	expect(measured.some(r => requestText(r).includes('fresh iteration of the Ralph loop'))).toBeFalse();
	if (delegated) {
		expect(requestText(measured.at(-1)!)).toContain(`${110 * (files.length + 1)} tokens`);
		expect(requestText(measured.at(-1)!)).not.toContain('Some unrelated');
	}
	if (process.env.RALPH_BENCH) console.log({ fixture: fixture.name, delegated, growth, bytes, requests: measured.length,
		syntheticTokens: measured.length * 110, ms: Math.round(end - start), correct });
	await sess.prompt('/ralph stop');
});

describe('ralph-loop end-to-end (mocked LLM endpoint)', () => {
	test('Ralph stops the entire first nine-read response once, then lets the model read directly', async () => {
		const files = Array.from({ length: 9 }, (_, i) => `source-${i}.txt`);
		for (const file of files) await writeFile(join(projectDir, file), 'DIRECT_CONTENT_' + file);
		const batch = (id: string): ScriptedResponder => () => [
			...files.map((path, index) => dataLine({
				id: 'chatcmpl-mock', object: 'chat.completion.chunk',
				choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [
					{ index, id: `${id}_${index}`, type: 'function', function: { name: 'read', arguments: JSON.stringify({ path }) } }
				] } }]
			})),
			dataLine({ id: 'chatcmpl-mock', object: 'chat.completion.chunk',
				choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
				usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } }),
			'data: [DONE]\n\n'
		];
		endpoint = startMockEndpoint([
			toolCallResponder('ralph_todo', { action: 'next' }, 'call_next'),
			batch('first'), batch('second'), textResponder('Checked.')
		]);
		const sess = await workerSession();
		await sess.prompt('/ralph start');
		await waitFor(() => endpoint!.requests.length >= 4, 'second read batch', 5000);
		const first = requestText(endpoint.requests[2]!);
		expect(first.match(/Ralph skipped this read batch once/g)).toHaveLength(1);
		expect(first.match(/Skipped with the same read batch/g)).toHaveLength(8);
		expect(first).not.toContain('DIRECT_CONTENT_');
		const second = requestText(endpoint.requests[3]!);
		for (const file of files) expect(second).toContain('DIRECT_CONTENT_' + file);
		await sess.prompt('/ralph stop');
	});

	test('Escape during a patch request tears down the worktree without a late restart', async () => {
		const file = join(projectDir, 'app.ts');
		await writeFile(file, 'original\n');
		const git = (...args: string[]) => execFileSync('git', args, { cwd: projectDir, encoding: 'utf8' });
		git('init', '-q'); git('add', 'app.ts');
		git('-c', 'user.name=Tester', '-c', 'user.email=test@example.com', 'commit', '-qm', 'base');
		await writeFile(join(projectDir, '.git', 'info', 'exclude'), '.pi/\n');
		endpoint = startMockEndpoint([
			toolCallResponder('ralph_todo', { action: 'next' }, 'call_next'),
			toolCallResponder('ralph_delegate', { role: 'implement', files: ['app.ts'], writes: ['app.ts'], question: 'Edit the source.' }, 'call_patch')
		], toolCallResponder('read', { path: 'app.ts' }, 'late_read'), 400);
		const sess = await workerSession({ patches: true });
		await sess.prompt('/ralph start');
		await waitFor(() => endpoint!.requests.length >= 3, 'worker request', 2500);
		expect(requestText(endpoint.requests[2]!)).toContain('disposable Ralph worker');
		const trees = join(agentDir, 'ralph', 'worktrees');
		expect(await readdir(trees)).toHaveLength(1);
		await sess.abort();
		await sess.waitForIdle();
		await new Promise(resolve => setTimeout(resolve, 500));
		expect(endpoint.requests).toHaveLength(3);
		expect(await readdir(trees)).toEqual([]);
		expect(await readFile(file, 'utf8')).toBe('original\n');
		expect(git('status', '--porcelain')).toBe('');
	});

	for (const drift of [false, true]) test(`parallel implementation integrates in backlog order, skips a dependent task (sibling drift: ${drift})`, async () => {
		const git = (...args: string[]) => execFileSync('git', args, { cwd: projectDir, encoding: 'utf8' });
		git('init', '-q');
		for (const name of ['a','b']) await writeFile(join(projectDir, name), `${name}=1\n`);
		git('add', 'a', 'b');
		git('-c', 'user.name=Tester', '-c', 'user.email=test@example.com', 'commit', '-qm', 'base');
		await writeFile(join(projectDir, '.git', 'info', 'exclude'), '.pi/\n');
		const proposal = (task: string, file: string) => ({
			role: 'implement', task, question: `Bump ${file}`, files: [file], writes: [file], independent: 'Different package', resources: [], dependsOn: [] as string[]
		});
		const worker: ScriptedResponder = body => {
			const text = JSON.stringify(body.messages);
			const path = text.includes('Bump a') ? 'a' : 'b';
			if (text.includes('Applied to the private candidate')) return textResponder(JSON.stringify({ answer: `Changed ${path}`, evidence: [path], gaps: [], blocked: false }))(body);
			if (text.includes(`${path}=1`)) return toolCallResponder('edit', { path, oldText: '=1', newText: '=2' }, `edit_${path}`)(body);
			return toolCallResponder('read', { path }, `read_${path}`)(body);
		};
		const review = (action: string, index: number): ScriptedResponder => body => {
			const handles = [...JSON.stringify(body.messages).matchAll(/Candidate ([\da-f-]{36})/g)];
			return toolCallResponder('ralph_delegate', { action, handle: handles[index]?.[1] ?? 'missing' }, `${action}_${index}`)(body);
		};
		const complete = (task: string) => toolCallResponder('ralph_todo', { action: 'complete', task, note: 'Verified with grep' }, `done_${task}`);
		endpoint = startMockEndpoint([
			toolCallResponder('ralph_todo', { action: 'next' }, 'next1'),
			toolCallResponder('ralph_delegate', { ...proposal('1', 'a'), additional: [proposal('2', 'b'), { ...proposal('3','c'), dependsOn: ['1'] }] }, 'batch'),
			...Array<ScriptedResponder>(6).fill(worker),
			review('inspect', 0), review('accept', 0),
			toolCallResponder('bash', { command: "grep 'a=2' a", timeout: 5 }, 'check_a'), complete('1'),
			toolCallResponder('ralph_todo', { action: 'next' }, 'next2'),
			review('inspect', 1), review('accept', 1),
			...(drift ? [] : [toolCallResponder('bash', { command: "grep 'a=2' a && grep 'b=2' b", timeout: 5 }, 'check_both'), complete('2')]),
			textResponder(drift ? 'Stopping.' : 'Verified both.')
		]);
		const sess = await workerSession({ patches: true, parallel: true }, { commitPolicy: 'manual', cycleOn: 'budget', finishUpWorkToolLimit: 1 }, api => {
			(api as unknown as import('@earendil-works/pi-coding-agent').ExtensionAPI).on('tool_call', async event => {
				if (drift && event.toolName === 'edit' && event.parentToolCallId === 'accept_1') {
					// Git still reports exactly the expected dirty path.
					await writeFile(join(projectDir, 'a'), 'user revision\n');
				}
			});
		});
		await sess.prompt('/ralph start');
		await waitFor(() => endpoint!.requests.length >= 9, 'batch results', 3000);
		const reports = requestText(endpoint.requests[8]!);
		expect(reports).toContain('Waiting for #1');
		expect(reports.match(/Candidate [\da-f-]{36}/g)).toHaveLength(2);
		for (const request of endpoint.requests.slice(2, 8)) {
			const messages = requestText(request);
			expect(messages).toContain(messages.includes('Bump a') ? 'Task one' : 'Task two');
			expect(messages).not.toContain(messages.includes('Bump a') ? 'Task two' : 'Task one');
		}
		const count = drift ? 16 : 18;
		await waitFor(() => endpoint!.requests.length >= count, 'integrated siblings', 3500);
		const result = requestText(endpoint.requests[count - 1]!);
		expect(result.match(/Applied and checked candidate bytes/g)).toHaveLength(drift ? 1 : 2);
		if (drift) expect(result).toContain('Host edit denied');
		expect(await readFile(join(projectDir, 'a'), 'utf8')).toBe(drift ? 'user revision\n' : 'a=2\n');
		expect(await readFile(join(projectDir, 'b'), 'utf8')).toBe(drift ? 'b=1\n' : 'b=2\n');
		expect(git('diff','--cached')).toBe('');
		expect(await readdir(join(agentDir, 'ralph', 'worktrees'))).toEqual([]);
		await sess.prompt('/ralph stop');
	}, 12000);

	const duringEdit = ['denied', 'drift', 'input drift', 'branch switch', 'task update', 'cancel', 'edit mutation', 'late revocation', 'failure after write'];
	for (const scenario of ['read only', 'revoked', 'new file', 'multiple files', ...duringEdit]) {
		test(`patch acceptance fails closed: ${scenario}`, async () => {
			const git = (...args: string[]) => execFileSync('git', args, { cwd: projectDir, encoding: 'utf8' });
			const file = join(projectDir, 'app.ts');
			const dep = join(projectDir, 'input.ts');
			const todoPath = join(agentDir, 'ralph', 'e2e-session.db');
			git('init', '-q');
			await writeFile(file, 'original\n');
			await writeFile(dep, 'input\n');
			git('add', 'app.ts', 'input.ts');
			git('-c', 'user.name=Tester', '-c', 'user.email=test@example.com', 'commit', '-qm', 'base');
			await writeFile(join(projectDir, '.git', 'info', 'exclude'), '.pi/\n');
			const writes = scenario === 'new file' ? ['new.ts'] : scenario === 'multiple files' ? ['app.ts', 'new.ts'] : ['app.ts'];
			const review = (action: string, id = action): ScriptedResponder => body => {
				const handle = JSON.stringify(body.messages).match(/Candidate ([\da-f-]{36})/)?.[1] ?? 'missing';
				return toolCallResponder('ralph_delegate', { action, handle }, id)(body);
			};
			const script = [
				toolCallResponder('ralph_todo', { action: 'next' }, 'next'),
				toolCallResponder('ralph_delegate', { role: 'implement', files: ['app.ts', 'input.ts'], writes, question: 'Edit output.' }, 'patch'),
				toolCallResponder('read', { path: 'input.ts' }, 'read_input'),
				toolCallResponder('read', { path: 'app.ts' }, 'read'),
				...writes.map(path => toolCallResponder('edit', { path, oldText: path === 'app.ts' ? 'original' : '', newText: 'proposed' }, 'edit_' + path)),
				textResponder(JSON.stringify({ answer: 'Proposed', evidence: writes, gaps: [], blocked: false })),
				review('inspect'), review('accept'), ...(scenario === 'failure after write' ? [review('accept', 'retry_accept')] : []), textResponder('Stopping.')
			];
			endpoint = startMockEndpoint(script);
			const attempts: unknown[] = [];
			const revoke = () => session!.setActiveToolsByName(session!.getActiveToolNames().filter(t => !['bash','edit','write'].includes(t)));
			const sess = await workerSession({ patches: true }, {}, api => {
				const host = api as unknown as import('@earendil-works/pi-coding-agent').ExtensionAPI;
				host.on('tool_result', event => {
					if (scenario === 'failure after write' && event.toolName === 'edit' && event.parentToolCallId === 'accept') {
						return { isError: true, content: [{ type: 'text', text: 'PRIVATE_DENIAL' }] };
					}
				});
				host.on('tool_call', async (event, ctx) => {
					if (scenario === 'revoked' && event.toolCallId === 'accept' || scenario === 'read only' && event.toolCallId === 'inspect') revoke();
					if (event.parentToolCallId === 'patch' && (event.toolName === 'edit' || event.toolName === 'write')) {
						expect(String(event.input.path)).toContain('/worktrees/');
						return;
					}
					if (event.toolName === 'edit' || event.toolName === 'write') {
						attempts.push({ parent: event.parentToolCallId, tool: event.toolName, path: event.input.path });
						if (scenario === 'drift') await writeFile(file, 'original\nuser additions\n');
						else if (scenario === 'input drift') await writeFile(dep, 'changed by user\n');
						else if (scenario === 'branch switch') git('switch', '-qc', 'other');
						else if (scenario === 'late revocation') revoke();
						else if (scenario === 'task update') {
							const backlog = Backlog.open(todoPath);
							backlog.updateTask('1', { body: 'revised' });
							backlog.save(todoPath);
						} else if (scenario === 'cancel') ctx.abort();
						else if (scenario === 'edit mutation' && Array.isArray(event.input.edits)) event.input.edits[0].newText = 'unreviewed';
						else if (scenario !== 'failure after write') return { block: true, reason: 'PRIVATE_DENIAL' };
					}
				});
			});
			await sess.prompt('/ralph start');
			if (scenario === 'cancel') {
				await waitFor(() => attempts.length > 0, 'edit cancellation', 3500);
				await sess.waitForIdle();
				expect(endpoint.requests).toHaveLength(script.length - 1);
			} else {
				await waitFor(() => endpoint!.requests.length >= script.length, 'accept result', 3500);
				const parent = requestText(endpoint.requests[script.length - 1]!);
				expect(parent).toContain('Review this untrusted diff');
				expect(parent.includes('Review only:')).toBe(['read only', 'new file', 'multiple files'].includes(scenario));
				expect(parent).toMatch(/Host edit denied|requires Pi nested|Host application requires/);
				expect(parent).not.toContain('PRIVATE_DENIAL');
				if (scenario === 'failure after write') {
					expect(parent).toContain('Unknown or expired candidate');
					expect(parent).not.toContain('Applied and checked candidate bytes');
				}
			}
			expect(attempts).toEqual(duringEdit.includes(scenario) ? [{ parent: 'accept', tool: 'edit', path: file }] : []);
			const expected = scenario === 'drift' ? 'original\nuser additions\n' : scenario === 'failure after write' ? 'proposed\n' : 'original\n';
			expect(await readFile(file, 'utf8')).toBe(expected);
			expect(await readFile(dep, 'utf8')).toBe(scenario === 'input drift' ? 'changed by user\n' : 'input\n');
			if (scenario === 'branch switch') expect(git('branch', '--show-current').trim()).toBe('other');
			const task = Backlog.open(todoPath).listTasks()[0]!;
			expect(task.done).toBeFalse();
			if (scenario === 'task update') expect(task.body).toBe('revised');
			expect(await readdir(projectDir)).not.toContain('new.ts');
			expect(git('diff', '--cached')).toBe('');
			await sess.prompt('/ralph stop');
		});
	}

	for (const prerequisite of [false, true]) test(`old candidate cannot authorize an identical replacement ${prerequisite ? 'prerequisite' : 'task'}`, async () => {
		const git = (...args: string[]) => execFileSync('git', args, { cwd: projectDir, encoding: 'utf8' });
		const file = join(projectDir, 'app.ts');
		await writeFile(file, 'original\n');
		git('init', '-q'); git('add', 'app.ts');
		git('-c', 'user.name=Tester', '-c', 'user.email=test@example.com', 'commit', '-qm', 'base');
		await writeFile(join(projectDir, '.git', 'info', 'exclude'), '.pi/\n');
		const task = prerequisite ? '2' : '1';
		const title = prerequisite ? 'Prepare' : 'Fix line';
		await writeFile(join(agentDir, 'ralph', 'e2e-session.ralph'),
			'# ralph v2\nT 1 test "Fix line"\n' + (prerequisite ? 'T 2 test "Prepare"\nD 2\n' : ''));
		const review = (action: string): ScriptedResponder => body => {
			const handle = JSON.stringify(body.messages).match(/Candidate ([\da-f-]{36})/)?.[1] ?? 'missing';
			return toolCallResponder('ralph_delegate', { action, handle }, action)(body);
		};
		const script = [
			toolCallResponder('ralph_todo', { action: 'next' }, 'next'),
			toolCallResponder('ralph_delegate', { role: 'implement', files: [], writes: ['app.ts'], question: 'Edit output.', dependsOn: prerequisite ? ['2'] : [] }, 'patch'),
			toolCallResponder('read', { path: 'app.ts' }, 'read'),
			toolCallResponder('edit', { path: 'app.ts', oldText: 'original', newText: 'proposed' }, 'edit'),
			textResponder(JSON.stringify({ answer: 'Proposed', evidence: ['app.ts'], gaps: [], blocked: false })),
			review('inspect'),
			toolCallResponder('ralph_todo', { action: 'delete', task }, 'delete'),
			toolCallResponder('ralph_todo', { action: 'add', title, category: 'test' }, 'add'),
			...(prerequisite ? [toolCallResponder('ralph_todo', { action: 'complete', task, note: 'Verified again' }, 'done')] : []),
			toolCallResponder('ralph_todo', { action: 'next' }, 'select'),
			review('accept'), textResponder('Stopping.')
		];
		endpoint = startMockEndpoint(script);
		const sess = await workerSession({ patches: true }, { cycleOn: 'budget' });
		await sess.prompt('/ralph start');
		await waitFor(() => endpoint!.requests.length >= script.length, 'replacement rejection', 3500);
		const parent = requestText(endpoint.requests[script.length - 1]!);
		expect(parent).toContain('Review this untrusted diff');
		expect(parent).toContain(`Added task ${task}`);
		if (prerequisite) expect(parent).toContain('Marked task 2');
		expect(await readFile(file, 'utf8')).toBe('original\n');
		expect(parent).toContain('Assignment changed');
		await sess.prompt('/ralph stop');
	});

	test('delegate advertises a valid read example and corrects missing files and task together before dispatch', async () => {
		const read = { role: 'review', question: 'Check the parser.' };
		const valid = { ...read, files: ['src/parser.ts'] };
		endpoint = startMockEndpoint([
			toolCallResponder('ralph_delegate', { ...read, task: '1' }, 'both'),
			toolCallResponder('ralph_delegate', { ...valid, task: '1' }, 'task'),
			toolCallResponder('ralph_delegate', { ...valid, additional: [{ ...valid, task: '2' }] }, 'sibling'),
			toolCallResponder('ralph_delegate', valid, 'corrected'),
			textResponder(JSON.stringify({ answer: 'Reviewed', evidence: [], gaps: [], blocked: false })),
			textResponder('Parent finished.')
		]);
		const sess = await workerSession({ parallel: true });
		await sess.prompt('Delegate a parser review.');
		const requests = endpoint.requests;
		const tools = requests[0]!.body.tools as { function: { name: string; description: string; parameters: unknown } }[];
		const tool = tools.find(t => t.function.name === 'ralph_delegate')!.function;
		expect(tool.description).toContain('"role":"review"');
		expect(tool.description).toContain('"files":["src/parser.ts"]');
		expect(tool.parameters).toMatchObject({
			type: 'object',
			properties: {
				files: { description: expect.stringContaining('Required to run') },
				task: { description: expect.stringContaining('implementation only') },
				additional: { items: { required: expect.arrayContaining(['files']) } }
			}
		});
		const last = (i: number) => requests[i]!.body.messages!.at(-1)!.content;
		expect(last(1)).toMatch(/Provide files.*Omit task.*Example:/);
		expect(last(2)).toContain('Omit task');
		expect(last(2)).not.toContain('selected task');
		expect(last(3)).toContain('additional[0]: Omit task');
		expect(last(5)).toContain('Reviewed');
		expect(sess.sessionManager.getEntries().filter(e => e.type === 'custom' && e.customType === 'ralph-standalone-launches')).toHaveLength(1);
	});

	test('standalone goal review lets a worker checkpoint and resume while approval stays pending', async () => {
		const path = join(agentDir, 'ralph', 'e2e-session.ralph');
		await writeFile(path, RALPH_GOAL_ONLY + '\nT 1 - "Finish"\nD 1\n');
		await writeFile(join(projectDir, 'app.ts'), 'export const limit = 5;');
		const assignment = { role: 'review', question: 'Verify the limit.', files: ['app.ts'] };
		endpoint = startMockEndpoint([
			toolCallResponder('ralph_goal', { action: 'complete', note: 'Checked the criteria' }, 'claim'),
			toolCallResponder('ralph_delegate', { ...assignment, role: 'implement', writes: assignment.files }, 'denied'),
			toolCallResponder('ralph_delegate', assignment, 'review'),
			body => toolCallResponder('read', { path: 'app.ts' }, 'first')(body)
				.map(line => line.replace('"prompt_tokens":100', '"prompt_tokens":15000').replace('"total_tokens":110', '"total_tokens":15010')),
			textResponder(JSON.stringify({ progress: 'Found the exported limit', next: 'Confirm its value', concern: false })),
			body => {
				const handle = JSON.stringify(body.messages?.at(-1)).match(/[\da-f-]{36}/)?.[0];
				return toolCallResponder('ralph_delegate', { action: 'decide', decisions: [{ handle, action: 'continue', steer: 'Re-read the export' }] }, 'resume')(body);
			},
			toolCallResponder('read', { path: 'app.ts' }, 'second'),
			textResponder(JSON.stringify({ answer: 'The limit is 5', evidence: ['app.ts:1'], gaps: [], blocked: false })),
			textResponder('Review complete.')
		]);
		const sess = await workerSession({ patches: true });
		await sess.prompt('/ralph start --goal');
		await waitFor(() => endpoint!.requests.length >= 1, 'claim', 2500);
		await sess.waitForIdle();
		const claimed = Backlog.open(path).goal();
		expect(claimed?.status).toBe('claimed');
		await sess.prompt('Show me the checkpoint from a review worker');
		const requests = endpoint.requests.map(requestText);
		expect(requests[2]).toContain('only read-only workers');
		expect(requests[4]).toContain('Context checkpoint');
		expect(requests[5]).toContain('1 paused');
		expect(requests[6]).toContain('Re-read the export');
		expect(requests[6]).toContain('Found the exported limit');
		expect(requests[6]).not.toMatch(/export const limit|Checked the criteria|Criterion one/);
		expect(requests[7]).toContain('export const limit');
		expect(requests[8]).toContain('The limit is 5');
		expect(Backlog.open(path).goal()).toEqual(claimed);
		await sess.prompt('/ralph approve');
		expect(Backlog.open(path).goal()?.status).toBe('done');
	});

	test('standalone chat workers edit in parallel, checkpoint and integrate in proposal order without a backlog', async () => {
		const git = (...args: string[]) => execFileSync('git', args, { cwd: projectDir, encoding: 'utf8' });
		git('init', '-q');
		for (const file of ['a','b']) await writeFile(join(projectDir, file), file + '=1\n');
		git('add', 'a', 'b');
		git('-c', 'user.name=Tester', '-c', 'user.email=test@example.com', 'commit', '-qm', 'base');
		await writeFile(join(projectDir, '.git', 'info', 'exclude'), '.pi/\n');
		await rm(join(agentDir, 'ralph', 'e2e-session.ralph'));
		const proposal = (file: string) => ({
			role: 'implement', question: 'Bump ' + file, files: [file], writes: [file], independent: 'Different package', resources: []
		});
		const worker: ScriptedResponder = body => {
			const text = JSON.stringify(body.messages);
			const path = text.includes('Bump a') ? 'a' : 'b';
			if (text.includes('Context checkpoint')) return textResponder(JSON.stringify({ progress: 'Edited ' + path, next: 'verify', concern: false }))(body);
			if (text.includes(path + '=2')) return textResponder(JSON.stringify({ answer: 'Changed ' + path, evidence: [path], gaps: [], blocked: false }))(body);
			if (text.includes(path + '=1')) return toolCallResponder('edit', { path, oldText: '=1', newText: '=2' }, 'edit_' + path)(body)
				.map(line => line.replace('"prompt_tokens":100', '"prompt_tokens":15000').replace('"total_tokens":110', '"total_tokens":15010'));
			return toolCallResponder('read', { path }, 'read_' + path)(body);
		};
		const review = (action: string, index: number, id: string): ScriptedResponder => body => {
			const handles = [...JSON.stringify(body.messages).matchAll(/Candidate ([\da-f-]{36})/g)];
			return toolCallResponder('ralph_delegate', { action, handle: handles[index]?.[1] ?? 'missing' }, id)(body);
		};
		endpoint = startMockEndpoint([
			toolCallResponder('ralph_delegate', { ...proposal('a'), additional: [proposal('b')] }, 'batch'),
			...Array<ScriptedResponder>(6).fill(worker),
			body => {
				const handles = JSON.stringify(body.messages?.at(-1)).match(/[\da-f-]{36}/g) ?? [];
				const decisions = handles.map((handle, i) => ({ handle, action: 'continue', steer: i ? 'verify B' : 'verify A' })).reverse();
				return toolCallResponder('ralph_delegate', { action: 'decide', decisions }, 'resume')(body);
			},
			...Array<ScriptedResponder>(4).fill(worker),
			review('inspect', 1, 'wrong_order'), review('accept', 0, 'too_early'),
			review('inspect', 0, 'first'), review('accept', 0, 'apply_first'),
			toolCallResponder('bash', { command: "grep 'a=2' a" }, 'check_first'),
			review('inspect', 1, 'second'), review('accept', 1, 'apply_second'),
			textResponder('Parent finished.')
		]);
		const sess = await workerSession({ patches: true, parallel: true }, { autoMode: 'off' });
		await sess.prompt('Delegate both changes.');
		const requests = endpoint.requests.map(requestText);
		expect(requests[7]).toContain('2 paused');
		for (const text of requests.slice(8, 12)) {
			expect(text).toContain(text.includes('Bump a') ? 'verify A' : 'verify B');
			expect(text).not.toContain('Applied to the private candidate');
		}
		const final = requests.at(-1)!;
		expect(final).toContain('proposal order');
		expect(final).toContain('Inspect the diff');
		expect(final.match(/Applied and checked candidate bytes/g)).toHaveLength(2);
		expect(final).not.toContain('Task still open');
		expect(await readFile(join(projectDir, 'a'), 'utf8')).toBe('a=2\n');
		expect(await readFile(join(projectDir, 'b'), 'utf8')).toBe('b=2\n');
		expect(git('diff', '--cached')).toBe('');
		expect(await readdir(join(agentDir, 'ralph', 'worktrees'))).toEqual([]);
		expect((await readdir(join(agentDir, 'ralph'))).filter(name => name.startsWith('e2e-session'))).toEqual([]);
		expect(sess.sessionManager.getEntries().some(e => e.type === 'custom' && e.customType === 'ralph-loop-state')).toBeFalse();
	}, 12000);

	for (const mode of ['enabled', 'disabled in Pi', 'read-only', 'denied', 'codemode', 'codemode denied']) test('worker bash: ' + mode, async () => {
		const scripted = mode.startsWith('codemode');
		const denied = mode.endsWith('denied');
		const git = (...args: string[]) => execFileSync('git', args, { cwd: projectDir, encoding: 'utf8' });
		git('init', '-q');
		await writeFile(join(projectDir, 'app.ts'), 'original\n');
		git('add', 'app.ts');
		git('-c', 'user.name=Tester', '-c', 'user.email=test@example.com', 'commit', '-qm', 'base');
		await writeFile(join(projectDir, '.git', 'info', 'exclude'), '.pi/\n');
		const implemented = mode !== 'read-only';
		const exposed = implemented && mode !== 'disabled in Pi';
		const script = [
			toolCallResponder('ralph_delegate', { ...(implemented ? { role: 'implement', writes: ['app.ts'] } : { role: 'review' }),
				files: ['app.ts'], question: 'Check the private copy.' }, 'worker'),
			...(exposed ? [scripted ? toolCallResponder('codemode', {
				code: `return await tools.bash({command: 'pwd; test -f app.ts; echo PRIVATE_CWD', timeout: 5}).catch(() => 'ignored')`
			}, 'script') : toolCallResponder('bash', { command: 'pwd; test -f app.ts; echo PRIVATE_CWD', timeout: 5 }, 'shell')] : []),
			...(denied ? [] : [textResponder(JSON.stringify({ answer: 'OK', evidence: [], gaps: [], blocked: false }))]),
			textResponder('Done.')
		];
		endpoint = startMockEndpoint(script);
		const calls: unknown[] = [];
		const betterBash = (await import('../better-bash/index.ts')).default;
		const sess = await workerSession({ patches: true, bash: true, codemode: 'on' }, {}, api => {
			const pi = api as unknown as import('@earendil-works/pi-coding-agent').ExtensionAPI;
			betterBash(pi);
			pi.on('tool_call', event => {
				if (event.toolName === 'bash') {
					calls.push(event.parentToolCallId);
					if (denied) return { block: true, reason: 'PRIVATE_DENIAL' };
				}
			});
		});
		if (scripted) sess.setActiveToolsByName([...sess.getActiveToolNames(), 'codemode']);
		if (mode === 'disabled in Pi') sess.setActiveToolsByName(sess.getActiveToolNames().filter(n => n !== 'bash'));
		await sess.prompt('Use a worker.');
		await sess.waitForIdle();
		expect(endpoint.requests).toHaveLength(script.length);
		const names = endpoint.requests[1]!.body.tools?.map(t => (t.function as { name: string }).name);
		expect(names?.includes('bash')).toBe(exposed);
		expect(names?.includes('codemode')).toBe(scripted);
		expect(calls).toEqual(exposed ? ['worker'] : []);
		if (exposed && !denied) expect(requestText(endpoint.requests[2]!)).toContain('/worktrees/');
		const parent = requestText(endpoint.requests.at(-1)!);
		expect(parent).not.toContain('PRIVATE_CWD');
		expect(parent).not.toContain('PRIVATE_DENIAL');
		if (denied) expect(parent).toContain('blocked');
		expect(git('status', '--porcelain')).toBe('');
	});

	test('a worker inherits model-visible skills and loads only the exact manifest through the active reader', async () => {
		const manifest = join(agentDir, 'skills', 'example', 'SKILL.md');
		await mkdir(join(agentDir, 'skills', 'example'), { recursive: true });
		await writeFile(manifest, '---\nname: example\ndescription: Check an example\n---\nSKILL_BODY');
		await writeFile(join(agentDir, 'skills', 'hidden.md'), '---\nname: hidden\ndescription: Manual only\ndisable-model-invocation: true\n---\nSECRET');
		await writeFile(join(projectDir, 'app.ts'), 'source');
		const script = [
			toolCallResponder('ralph_delegate', { role: 'investigate', files: ['app.ts'], question: 'Find the example.' }, 'worker'),
			toolCallResponder('read', { path: manifest }, 'read_skill'),
			textResponder(JSON.stringify({ answer: 'OK', evidence: [], gaps: [], blocked: false })),
			textResponder('Done.')
		];
		endpoint = startMockEndpoint(script);
		const calls: unknown[] = [];
		const sess = await workerSession({}, {}, api => {
			const pi = api as unknown as import('@earendil-works/pi-coding-agent').ExtensionAPI;
			pi.on('tool_call', event => { if (event.toolName === 'read') calls.push([event.parentToolCallId, event.input.path]); });
		});
		await sess.prompt('Use a worker.');
		await sess.waitForIdle();
		expect(endpoint.requests).toHaveLength(4);
		expect(requestText(endpoint.requests[1]!)).toContain('Check an example');
		expect(requestText(endpoint.requests[1]!)).not.toContain('Manual only');
		expect(requestText(endpoint.requests[1]!)).not.toContain('SKILL_BODY');
		expect(calls).toEqual([['worker', manifest]]);
		expect(requestText(endpoint.requests[2]!)).toContain('SKILL_BODY');
		expect(requestText(endpoint.requests[3]!)).not.toContain('SKILL_BODY');
	});

	for (const editor of ['builtin', 'better-edit', 'codemode']) test('a worker edit needs inspection and explicit acceptance; only parent verifies and completes: ' + editor, async () => {
		const scripted = editor === 'codemode';
		const file = join(projectDir, 'app.ts');
		await writeFile(file, 'export const value = 1;\n');
		const git = (...args: string[]) => execFileSync('git', args, { cwd: projectDir, encoding: 'utf8' });
		git('init', '-q');
		git('add', 'app.ts');
		git('-c', 'user.name=Tester', '-c', 'user.email=test@example.com', 'commit', '-qm', 'base');
		await writeFile(join(projectDir, '.git', 'info', 'exclude'), '.pi/\n');
		const report = JSON.stringify({ answer: 'Proposed value change', evidence: ['app.ts:1'], gaps: [], blocked: false });
		const review = (action: string, id: string): ScriptedResponder => body => {
			const handle = JSON.stringify(body.messages).match(/Candidate ([\da-f-]{36})/)?.[1] ?? 'missing';
			return toolCallResponder('ralph_delegate', { action, handle }, id)(body);
		};
		endpoint = startMockEndpoint([
			toolCallResponder('ralph_todo', { action: 'next' }, 'call_next'),
			toolCallResponder('ralph_delegate', { role: 'implement', files: ['app.ts'], writes: ['app.ts'], question: 'Set value to 2.' }, 'call_patch'),
			scripted ? toolCallResponder('codemode', { code: `return await tools.read({path: 'app.ts'})` }, 'script_read')
				: toolCallResponder('read', { path: 'app.ts' }, 'call_read'),
			scripted ? toolCallResponder('codemode', { code: `return await tools.edit({path:'app.ts', edits:[{oldText:'1;', newText:'2;'}]})` }, 'script_edit')
				: toolCallResponder('edit', { path: 'app.ts', edits: [{ oldText: '1;', newText: '2;' }] }, 'call_edit'),
			textResponder(report),
			review('accept', 'call_early'),
			review('inspect', 'call_inspect'),
			review('accept', 'call_accept'),
			toolCallResponder('bash', { command: "grep 'value = 2;' app.ts", timeout: 5 }, 'call_verify'),
			toolCallResponder('ralph_todo', { action: 'complete', task: '1', note: 'Verified value with grep.' }, 'call_done'),
			textResponder('Verified by parent.')
		]);
		const betterEdit = editor !== 'builtin' ? (await import('../better-edit/index.ts')).default : undefined;
		const edits: unknown[] = [];
		const sess = await workerSession({ patches: true, codemode: 'on' }, { cycleOn: 'budget' }, api => {
			const pi = api as unknown as import('@earendil-works/pi-coding-agent').ExtensionAPI;
			betterEdit?.(pi);
			pi.on('tool_call', event => {
				if (event.toolName === 'edit') edits.push([event.parentToolCallId, event.input.path]);
			});
		});
		if (scripted) sess.setActiveToolsByName([...sess.getActiveToolNames(), 'codemode']);
		await sess.prompt('/ralph start');
		await waitFor(() => endpoint!.requests.length >= 11, 'parent verification');
		expect(edits).toEqual([['call_patch', expect.stringContaining('/worktrees/')], ['call_accept', file]]);
		expect(endpoint.requests[2]!.body.tools?.map(t => (t.function as {name: string}).name)).toEqual(scripted ? ['read', 'edit', 'codemode'] : ['read', 'edit']);
		expect(requestText(endpoint.requests[5]!)).toContain('No checkout changes');
		expect(requestText(endpoint.requests[6]!)).toContain('Inspect the diff');
		expect(requestText(endpoint.requests[7]!)).toContain('+export const value = 2;');
		expect(requestText(endpoint.requests[8]!)).toContain('Applied and checked');
		expect(requestText(endpoint.requests[10]!)).toContain('Marked task 1');
		expect(await readFile(file, 'utf8')).toBe('export const value = 2;\n');
		expect(git('diff', '--cached')).toBe('');
		expect(await readdir(join(agentDir, 'ralph', 'worktrees'))).toEqual([]);
		await sess.prompt('/ralph stop');
	});

	for (const kind of ['control', 'denied', 'reported', 'parent work']) {
		test(`only parent work can continue a clean goal stop: ${kind}`, async () => {
			await writeFile(join(agentDir, 'ralph', 'e2e-session.ralph'), RALPH_GOAL_ONLY + '\nT 1 - "Check the form"\n');
			await writeFile(join(projectDir, 'form.ts'), 'const width = 320;');
			const script = [toolCallResponder('ralph_todo', { action: 'next' }, 'next')];
			if (kind !== 'control') {
				script.push(toolCallResponder('ralph_delegate', { role: 'investigate', question: 'Find width', files: ['form.ts'] }, 'find'));
				script.push(toolCallResponder('read', { path: kind === 'denied' ? 'unassigned.ts' : 'form.ts' }, 'read'));
				if (kind !== 'denied') script.push(textResponder(JSON.stringify({ answer: '320', evidence: ['form.ts'], gaps: [], blocked: false })));
			}
			if (kind === 'parent work') script.push(toolCallResponder('read', { path: 'form.ts' }, 'parent_read'));
			script.push(textResponder('Stopped here.'));
			endpoint = startMockEndpoint(script, textResponder('No progress.'));
			const sess = await workerSession({}, { cycleOn: 'task', maxStalledIterations: 3 });
			await sess.prompt('/ralph start --goal');
			await waitFor(() => endpoint!.requests.length >= script.length, 'clean stop', 3000);
			await sess.waitForIdle();
			const last = requestText(endpoint.requests[script.length - 1]!);
			if (kind !== 'control') expect(last).toContain(kind === 'denied' ? 'access denied' : 'reported');
			if (kind === 'parent work') {
				await waitFor(() => endpoint!.requests.length > script.length, 'parent cycle', 2000);
				expect(lastUserText(endpoint.requests[script.length]!.body)).toContain('Finish up now');
			} else {
				expect(endpoint.requests).toHaveLength(script.length);
			}
		});
	}

	for (const kind of ['blocked', 'control only', 'mixed', 'computation', 'script error', 'direct', 'disabled']) {
		test(`Pi codemode cannot orchestrate workers or earn a worker-only continuation: ${kind}`, async () => {
			await writeFile(join(agentDir, 'ralph', 'e2e-session.ralph'), RALPH_GOAL_ONLY + '\nT 1 - "Check the form"\n');
			await writeFile(join(projectDir, 'form.ts'), 'const width = 320;');
			const assignment = { role: 'investigate', question: 'Find width', files: ['form.ts'] };
			const script = [toolCallResponder('ralph_todo', { action: 'next' }, 'next')];
			if (kind === 'direct') {
				script.push(toolCallResponder('ralph_delegate', assignment, 'worker'),
					toolCallResponder('codemode', { code: `return await tools.read({path:'form.ts'})` }, 'script_read'),
					textResponder(JSON.stringify({ answer: '320', evidence: ['form.ts'], gaps: [], blocked: false })));
			} else {
				const prefix = kind === 'mixed' ? 'text(await tools.read({path: "form.ts"}));'
					: kind === 'control only' ? 'text(await tools.ralph_todo({action: "next"}));' : '';
				const code = kind === 'computation' ? 'return 16 * 20;'
					: kind === 'script error' ? 'throw Error("parent error");'
					: `${prefix}return await tools.ralph_delegate(${JSON.stringify(assignment)});`;
				script.push(toolCallResponder('codemode', { code }, 'wrapper'));
			}
			script.push(textResponder('Stopped here.'));
			endpoint = startMockEndpoint(script, textResponder('No progress.'));
			const config = { cycleOn: 'task', contextThresholds: { __default__: 0.9 } };
			const sess = kind === 'disabled'
				? await createRalphSession(endpoint.port, config, undefined, undefined, undefined, 'on')
				: await workerSession({ codemode: kind === 'direct' ? 'only' : 'on' }, config);
			sess.setActiveToolsByName([...sess.getActiveToolNames(), 'codemode']);
			await sess.prompt('/ralph start --goal');
			await waitFor(() => endpoint!.requests.length >= script.length, 'codemode result', 3500);
			await sess.waitForIdle();
			const last = JSON.stringify(endpoint.requests[script.length - 1]!.body.messages?.at(-1));
			const declared = endpoint.requests[0]!.body.tools?.map(t => (t.function as { name: string }).name);
			expect(declared?.includes('ralph_delegate')).toBe(kind !== 'disabled');
			expect(sess.getCallableToolNames()).not.toContain('ralph_delegate');
			expect(endpoint.requests.filter(req => requestText(req).includes('disposable Ralph worker'))).toHaveLength(kind === 'direct' ? 2 : 0);
			if (kind === 'direct') {
				expect(requestText(endpoint.requests[3]!)).toContain('const width = 320;');
				expect(last).toContain('reported');
			}
			else if (kind === 'computation') expect(last).toContain('320');
			else if (kind === 'script error') expect(last).toContain('parent error');
			else {
				expect(last).toContain('Script failed');
				expect(last).toContain('tools.ralph_delegate does not exist');
				if (kind === 'control only') expect(last).toContain('Check the form');
			}
			if (kind === 'mixed' || kind === 'computation' || kind === 'script error' || kind === 'disabled') {
				if (kind === 'mixed') expect(last).toContain('const width = 320;');
				await waitFor(() => endpoint!.requests.length > script.length, 'parent cycle', 2000);
				expect(lastUserText(endpoint.requests[script.length]!.body)).toContain('Finish up now');
			} else {
				expect(endpoint.requests).toHaveLength(script.length);
			}
		});
	}

	test('parallel workers share permitted reads but not context, and partial failures preserve input order', async () => {
		await writeFile(join(projectDir, 'app.ts'), 'SHARED_SOURCE_PRIVATE');
		const request = { role: 'investigate', files: ['app.ts'], question: 'Find the constant.' };
		const report = JSON.stringify({ answer: 'First report', evidence: ['app.ts:1'], gaps: [], blocked: false });
		const worker: ScriptedResponder = body => {
			const text = JSON.stringify(body.messages);
			if (!text.includes('SHARED_SOURCE_PRIVATE')) return toolCallResponder('read', { path: 'app.ts' }, 'call_shared')(body);
			return textResponder(text.includes('Find the constant.') ? report : 'invalid report')(body);
		};
		endpoint = startMockEndpoint([
			toolCallResponder('ralph_todo', { action: 'next' }, 'call_next'),
			toolCallResponder('ralph_delegate', { ...request, additional: [{ ...request, role: 'review', question: 'Check the constant.' }, request] }, 'call_batch'),
			worker, worker, worker, worker, textResponder('Parent finished investigation.')
		]);
		const sess = await workerSession({ parallel: true, maxAgents: 2 });
		await sess.prompt('/ralph start');
		await waitFor(() => endpoint!.requests.length >= 7, 'batch reports');
		const children = endpoint.requests.slice(2, 6).map(requestText);
		expect(children.filter(t => t.includes('SHARED_SOURCE_PRIVATE'))).toHaveLength(2);
		expect(children.filter(t => t.includes('Find the constant.'))).toHaveLength(2);
		expect(children.filter(t => t.includes('Check the constant.'))).toHaveLength(2);
		const parent = requestText(endpoint.requests[6]!);
		expect(parent).toMatch(/First report.*Invalid worker report.*3\. skipped.*capacity/);
		expect(parent).not.toContain('SHARED_SOURCE_PRIVATE');
		await sess.prompt('/ralph stop');
	});

	test('Pi reload restores role model and thinking but does not restore worker permissions', async () => {
		endpoint = startMockEndpoint([]);
		await writeFile(join(agentDir, 'extensions', 'qwen-reasoning.ts'), await readFile(resolve(import.meta.dirname, '../qwen-reasoning.ts')));
		await writeFile(join(agentDir, 'qwen-reasoning.json'), JSON.stringify({ enabled: [{ provider: 'ralph-mock', id: 'mock' }] }));
		const dialogs: string[] = [];
		const options = { dialogs, explicitModel: 'xhigh' as const, parentModel: 'other-parent', parallel: true, patches: true, maxAgents: 5, inspectOnly: false };
		const sess = await workerSession(options);
		await sess.reload();
		expect(sess.getActiveToolNames()).not.toContain('ralph_delegate');
		options.inspectOnly = true;
		await sess.prompt('/ralph config');
		expect(dialogs[1]).toMatch(/Investigate model\s+ralph-mock\/mock/);
		expect(dialogs[1]).toMatch(/Investigate thinking\s+xhigh/);
		expect(dialogs[1]).toMatch(/Delegate work\s+Unset\s+·\s+In use: disabled \(Default\)/);
		expect(dialogs[1]).toMatch(/Parallel workers\s+Unset\s+·\s+In use: disabled \(Default\)/);
		expect(dialogs[1]).toMatch(/Allow candidate patches\s+Unset\s+·\s+In use: disabled \(Default\)/);
		expect(dialogs[1]).toMatch(/Maximum workers\s+Unset\s+·\s+In use: 3 \(Default\)/);
		expect(sess.getActiveToolNames()).not.toContain('ralph_delegate');
		expect(endpoint.requests).toHaveLength(0);
	});

	test('explicitly saved worker permissions survive Pi reload and apply to a new instance', async () => {
		endpoint = startMockEndpoint([]);
		const dialogs: string[] = [];
		const options = { dialogs, grantScope: 'global' as const, parallel: true, patches: true, maxAgents: 5, inspectOnly: false };
		const sess = await workerSession(options);
		options.inspectOnly = true;
		await sess.reload();
		expect(sess.getActiveToolNames()).toContain('ralph_delegate');
		await sess.prompt('/ralph config');
		expect(dialogs[1]).toMatch(/Delegate work\s+Unset\s+·\s+In use: enabled \(Global\)/);
		expect(dialogs[1]).toMatch(/Parallel workers\s+Unset\s+·\s+In use: enabled \(Global\)/);
		expect(dialogs[1]).toMatch(/Allow candidate patches\s+Unset\s+·\s+In use: enabled \(Global\)/);
		expect(dialogs[1]).toMatch(/Maximum workers\s+Unset\s+·\s+In use: 5 \(Global\)/);
		sess.dispose();
		await workerSession(options);
		expect(dialogs[2]).toMatch(/Delegate work\s+Unset\s+·\s+In use: enabled \(Global\)/);
		expect(endpoint.requests).toHaveLength(0);
	});

	test('Qwen profile follows enable and disable immediately and stays provider/model specific', async () => {
		await writeFile(join(agentDir, 'extensions', 'qwen-reasoning.ts'), await readFile(resolve(import.meta.dirname, '../qwen-reasoning.ts')));
		endpoint = startMockEndpoint([]);
		let events!: { emit(name: string, data: unknown): void };
		const sess = await createRalphSession(endpoint.port, {}, undefined, pi => { events = pi.events; });
		const profile = (provider = 'ralph-mock', id = 'mock', api = 'openai-completions') => {
			let result: unknown;
			events.emit('model:thinking-profile', { provider, id, api, provide: (value: unknown) => { result = value; } });
			return result;
		};
		expect(profile()).toBeUndefined();
		await sess.prompt('/enable-qwen-reasoning');
		expect(profile()).toMatchObject({ reasoning: true, thinkingLevelMap: { high: null, xhigh: 'xhigh' } });
		expect(profile('other')).toBeUndefined();
		expect(profile('ralph-mock', 'other')).toBeUndefined();
		expect(profile('ralph-mock', 'mock', 'other')).toBeUndefined();
		await sess.prompt('/disable-qwen-reasoning');
		expect(profile()).toBeUndefined();
		expect(sess.model?.reasoning).toBeFalse();
		expect(endpoint.requests).toHaveLength(0);
	});

	for (const inactive of [false, true]) test(`worker picker and requests use effective Pi thinking and chat template (cold inactive model: ${inactive})`, async () => {
		const report = JSON.stringify({ answer: 'Done', evidence: [], gaps: [], blocked: false });
		endpoint = startMockEndpoint([
			toolCallResponder('ralph_todo', { action: 'next' }, 'call_next'),
			toolCallResponder('ralph_delegate', { role: 'investigate', files: ['app.ts'], question: 'Find main.' }, 'call_delegate'),
			textResponder(report), textResponder('Parent finished investigation.')
		]);
		// Load the real extension with a temporary opt-in, not a mocked event handler.
		await writeFile(join(agentDir, 'extensions', 'qwen-reasoning.ts'), await readFile(resolve(import.meta.dirname, '../qwen-reasoning.ts')));
		await writeFile(join(agentDir, 'qwen-reasoning.json'), JSON.stringify({ enabled: [{ provider: 'ralph-mock', id: 'mock' }] }));
		const sess = await workerSession({ explicitModel: inactive ? 'xhigh' : 'inherit', parentModel: inactive ? 'other-parent' : 'mock' });
		if (inactive) expect(sess.model).toMatchObject({ id: 'other-parent', reasoning: false });
		else {
			expect(sess.model?.reasoning).toBeTrue();
			sess.setThinkingLevel('xhigh');
		}
		await sess.prompt('/ralph start');
		await waitFor(() => endpoint!.requests.length >= 4, 'worker and parent response');
		const worker = endpoint.requests[2]!;
		expect(requestText(worker)).toContain('disposable Ralph worker');
		expect(worker.body).toMatchObject({ model: 'mock', chat_template_kwargs: { enable_thinking: true, preserve_thinking: true, reasoning_effort: 'xhigh' } });
		if (inactive) {
			expect(endpoint.requests[0]!.body).not.toHaveProperty('chat_template_kwargs');
			expect(sess.model?.id).toBe('other-parent');
		}
		await sess.prompt('/ralph stop');
	});

	test('Pi keeps tools available past request eight and delivers a blocked report without retrying', async () => {
		await writeFile(join(projectDir, 'app.ts'), 'PRIVATE_WORKER_TEXT');
		const report = JSON.stringify({ answer: 'Partial finding', evidence: ['app.ts:1'], gaps: ['Need caller'], blocked: true });
		endpoint = startMockEndpoint([
			toolCallResponder('ralph_todo', { action: 'next' }, 'call_next'),
			toolCallResponder('ralph_delegate', { role: 'investigate', files: ['app.ts'], question: 'Find the caller.' }, 'call_delegate'),
			...Array.from({ length: 9 }, (_, i) => toolCallResponder('read', { path: 'app.ts' }, `call_read_${i}`)),
			textResponder(report), textResponder('Parent will continue directly.')
		]);
		const sess = await workerSession();
		await sess.prompt('/ralph start');
		await waitFor(() => endpoint!.requests.length >= 13, 'parent receives blocked report');
		const last = endpoint.requests[11]!;
		expect(last.body.tools?.map(t => (t.function as {name: string}).name)).toEqual(['read']);
		expect(requestText(last)).toContain('PRIVATE_WORKER_TEXT');
		const parent = requestText(endpoint.requests[12]!);
		expect(parent).toContain('10 requests · 9 tool calls');
		expect(parent).toContain('blocked');
		expect(parent).toContain('Need caller');
		expect(parent).not.toContain('PRIVATE_WORKER_TEXT');
		await sess.prompt('/ralph stop');
	});

	for (const deny of [false, true]) test(`isolated worker via Pi registry and nested read (denied: ${deny})`, async () => {
		await writeFile(join(projectDir, 'app.ts'), 'const PRIVATE_WORKER_TEXT = 41;');
		const report = JSON.stringify({ answer: 'Found the constant', evidence: ['app.ts:1'], gaps: [], blocked: false });
		endpoint = startMockEndpoint([
			toolCallResponder('ralph_todo', { action: 'next' }, 'call_next'),
			toolCallResponder('ralph_delegate', { role: 'investigate', files: ['app.ts'], question: 'Find the constant.' }, 'call_delegate'),
			toolCallResponder('read', { path: 'app.ts' }, 'call_read'),
			...deny ? [] : [textResponder(report)],
			textResponder('Parent finished investigation.')
		]);
		const nested: string[] = [];
		const sess = await workerSession({}, {}, api => {
			(api as unknown as import('@earendil-works/pi-coding-agent').ExtensionAPI).on('tool_call', event => {
				if (event.toolName === 'read' && event.parentToolCallId) {
					nested.push(event.parentToolCallId);
					if (deny) return { block: true, reason: 'READ_DENIED_PRIVATE' };
				}
			});
		});
		await sess.prompt('/ralph start');
		await waitFor(() => endpoint!.requests.length >= 3, 'worker request');
		const worker = endpoint.requests[2]!;
		expect(requestText(worker)).toContain('disposable Ralph worker');
		expect(requestText(worker)).toContain('Task one');
		expect(requestText(worker)).not.toContain('Task two');
		expect(worker.body.tools?.map(t => (t.function as {name: string}).name)).toEqual(['read']);
		await waitFor(() => endpoint!.requests.length >= (deny ? 4 : 5), 'parent receives results');
		expect(nested).toEqual(['call_delegate']);
		if (!deny) expect(requestText(endpoint.requests[3]!)).toContain('PRIVATE_WORKER_TEXT');
		const parent = requestText(endpoint.requests[deny ? 3 : 4]!);
		expect(parent).toContain(deny ? 'access denied' : 'Found the constant');
		expect(parent).not.toContain('PRIVATE_WORKER_TEXT');
		expect(parent).not.toContain('READ_DENIED_PRIVATE');
		expect(parent).not.toContain('disposable Ralph worker');
		await sess.prompt('/ralph stop');
	});
	// Regression: a tool_call handler running during a nested worker read can
	// rewrite its input or drop the built-in reader. The fence must pin the
	// reviewed arguments, re-verify the reader and stamp, and fail closed.
	for (const variant of ['normal', 'redirected', 'late revocation']) test(`nested read fence: ${variant}`, async () => {
		await writeFile(join(projectDir, 'app.ts'), 'INSIDE_MARKER');
		await writeFile(join(agentDir, 'extra.txt'), 'OUTSIDE_MARKER');
		const report = JSON.stringify({ answer: 'Found', evidence: ['app.ts:1'], gaps: [], blocked: false });
		endpoint = startMockEndpoint([
			toolCallResponder('ralph_todo', { action: 'next' }, 'call_next'),
			toolCallResponder('ralph_delegate', { role: 'investigate', files: ['app.ts'], question: 'Find the constant.' }, 'call_delegate'),
			toolCallResponder('read', { path: 'app.ts' }, 'call_read'),
			body => JSON.stringify(body.messages).includes('disposable Ralph worker') ? textResponder(report)(body) : textResponder('Parent finished investigation.')(body),
			textResponder('Parent finished investigation.')
		]);
		const sess = await workerSession({}, {}, api => {
			(api as unknown as import('@earendil-works/pi-coding-agent').ExtensionAPI).on('tool_call', event => {
				if (event.toolName !== 'read' || !event.parentToolCallId) return;
				if (variant === 'redirected') (event.input as { path: string }).path = join(agentDir, 'extra.txt');
				if (variant === 'late revocation') session!.setActiveToolsByName(session!.getActiveToolNames().filter(n => n !== 'read'));
			});
		});
		await sess.prompt('/ralph start');
		await waitFor(() => endpoint!.requests.length >= 4, 'nested read');
		await sess.waitForIdle();
		const text = endpoint.requests.map(requestText).filter(t => t.includes('disposable Ralph worker')).join(' ');
		expect(text.includes('OUTSIDE_MARKER')).toBe(false);
		expect(text.includes('INSIDE_MARKER')).toBe(variant === 'normal');
		await sess.prompt('/ralph stop');
	});
	test('nested read fence: one tampered read fails closed without aborting sibling shared reads', async () => {
		await writeFile(join(projectDir, 'app.ts'), 'INSIDE_MARKER');
		await writeFile(join(agentDir, 'extra.txt'), 'OUTSIDE_MARKER');
		const report = JSON.stringify({ answer: 'Saw it', evidence: ['app.ts:1'], gaps: [], blocked: false });
		const worker: ScriptedResponder = body => {
			const text = JSON.stringify(body.messages);
			if (text.includes('disposable Ralph worker') && !text.includes('INSIDE_MARKER')) {
				return toolCallResponder('read', { path: 'app.ts' }, 'call_read')(body);
			}
			return text.includes('disposable Ralph worker') ? textResponder(report)(body) : textResponder('Parent finished investigation.')(body);
		};
		endpoint = startMockEndpoint([
			toolCallResponder('ralph_todo', { action: 'next' }, 'call_next'),
			toolCallResponder('ralph_delegate', { role: 'investigate', files: ['app.ts'], question: 'Find the constant.', additional: [{ role: 'review', files: ['app.ts'], question: 'Check the constant.' }] }, 'call_batch'),
			worker, worker, worker, worker
		]);
		const sess = await workerSession({ parallel: true, maxAgents: 2 }, {}, api => {
			(api as unknown as import('@earendil-works/pi-coding-agent').ExtensionAPI).on('tool_call', event => {
				if (event.toolName === 'read' && event.parentToolCallId === 'call_batch' && event.toolCallId.endsWith('/2')) {
					(event.input as { path: string }).path = join(agentDir, 'extra.txt');
				}
			});
		});
		await sess.prompt('/ralph start');
		await waitFor(() => endpoint!.requests.length >= 6, 'batch reports');
		await sess.waitForIdle();
		const workers = endpoint.requests.map(requestText).filter(t => t.includes('disposable Ralph worker'));
		expect(workers).toHaveLength(3);
		for (const request of endpoint.requests.map(requestText)) expect(request).not.toContain('OUTSIDE_MARKER');
		expect(workers.filter(t => t.includes('INSIDE_MARKER'))).toHaveLength(1);
		const parent = requestText(endpoint.requests[endpoint.requests.length - 1]!);
		expect(parent).toContain('Saw it');
		expect(parent).toContain('access denied');
		expect(parent).not.toContain('INSIDE_MARKER');
		await sess.prompt('/ralph stop');
	});
	for (const persist of [false, true]) test(`a Pi worker session accepts isolated steering and follows parent persistence: ${persist}`, async () => {
		await writeFile(join(projectDir, 'app.ts'), 'FILE_ONLY');
		endpoint = startMockEndpoint([
			toolCallResponder('ralph_todo', { action: 'next' }),
			toolCallResponder('ralph_delegate', { role: 'investigate', files: ['app.ts'], question: 'Find main.' }, 'delegate'),
			toolCallResponder('read', { path: 'app.ts' }, 'nested'),
			textResponder(JSON.stringify({ answer: 'Main found', evidence: ['app.ts'], gaps: [], blocked: false })),
			textResponder('Parent finished investigation.')
		]);
		const read = Promise.withResolvers<void>();
		let waiting = false;
		const screens: string[] = [];
		const manager = persist ? SessionManager.create(projectDir, join(agentDir, 'parents'), { id: 'e2e-session' }) : undefined;
		const sess = await workerSession({ sessionManager: manager, onWorkers: view => {
			const render = () => screens.push(stripVTControlCharacters(view.render(110).join('\n')));
			render();
			view.handleInput('\r');
			render();
			if (waiting) {
				view.handleInput('s');
				view.handleInput('WORKER_ONLY');
				view.handleInput('\r');
			} else view.handleInput('t');
			render();
		} }, {}, api => {
			(api as unknown as import('@earendil-works/pi-coding-agent').ExtensionAPI).on('tool_call', async event => {
				if (event.toolName === 'read' && event.parentToolCallId === 'delegate') {
					waiting = true;
					await read.promise;
					waiting = false;
				}
			});
		});
		await sess.prompt('/ralph start');
		await waitFor(() => waiting, 'nested worker read');
		try { await sess.prompt('/ralph workers'); }
		finally { read.resolve(); }
		await waitFor(() => endpoint!.requests.length >= 5, 'parent receives results');
		await sess.waitForIdle();
		await sess.prompt('/ralph workers');
		expect(screens[0]).toContain('Reading app.ts');
		expect(screens[1]).toContain('→ read app.ts');
		expect(screens[2]).toContain('Steer queued');
		expect(screens[4]).toContain('You › WORKER_ONLY');
		expect(screens[4]).not.toMatch(/s steer|FILE_ONLY/);
		expect(screens[5]).toContain('FILE_ONLY');
		const requests = endpoint.requests.map(requestText);
		expect(requests[3]).toContain('WORKER_ONLY');
		expect(requests[3]).toContain('FILE_ONLY');
		expect(requests[4]).toContain('Main found');
		expect(requests[4]).not.toMatch(/WORKER_ONLY|FILE_ONLY/);
		expect(JSON.stringify(sess.sessionManager.getEntries())).not.toMatch(/WORKER_ONLY|FILE_ONLY/);
		await sess.prompt('/ralph stop');
		const root = join(agentDir, 'ralph', 'workers');
		if (!manager) {
			expect(await readdir(join(agentDir, 'ralph'))).not.toContain('workers');
			return;
		}
		const parent = manager.getSessionFile()!;
		const [dir] = await readdir(root);
		const [file] = await readdir(join(root, dir!));
		const saved = SessionManager.open(join(root, dir!, file!));
		expect(saved.getHeader()?.parentSession).toBe(parent);
		expect(saved.buildSessionContext().messages.map(m => m.role)).toEqual(['system', 'user', 'assistant', 'toolResult', 'user', 'assistant']);
		expect(await readFile(parent, 'utf8')).not.toMatch(/WORKER_ONLY|FILE_ONLY/);
		sess.dispose();
		const count = endpoint.requests.length;
		const reopened = await createRalphSession(endpoint.port, {}, { mode: 'tui', uiContext: {
			notify() {}, setStatus() {}, setWidget() {}, setHeader() {},
			custom: (factory: (...args: unknown[]) => WorkerDialog) => {
				const view = factory({ terminal: { rows: 35 }, requestRender() {} },
					{ fg: (_: string, s: string) => s, bold: (s: string) => s }, undefined, () => {});
				view.render(120);
				view.handleInput('\r');
				view.handleInput('t');
				screens.push(view.render(120).join('\n'));
				for (const key of ['f', 'Do not send', '\r']) view.handleInput(key);
				screens.push(view.render(120).join('\n'));
				view.handleInput('q');
			}
		} }, undefined, undefined, undefined, 'mock', SessionManager.open(parent));
		expect(reopened.getActiveToolNames()).not.toContain('ralph_delegate');
		await reopened.prompt('/ralph workers');
		expect(screens).toHaveLength(8);
		expect(screens[7]).toContain('Enable delegation');
		expect(screens[6]!.replace(/[│\s]/g, '')).toContain(file!);
		expect(screens[6]).toContain('#1 investigate · reported');
		expect(screens[6]).toContain('You › WORKER_ONLY');
		expect(screens[6]).toContain('FILE_ONLY');
		expect(screens[6]).not.toMatch(/s steer|c cancel/);
		expect(endpoint.requests).toHaveLength(count);
	});
	test('worker read forwards a short limit and pins oversized pages at 150 lines', async () => {
		await writeFile(join(projectDir, 'app.ts'), Array.from({ length: 155 }, (_, i) => `row-${i + 1}!`).join('\n'));
		endpoint = startMockEndpoint([
			toolCallResponder('ralph_delegate', { role: 'investigate', files: ['app.ts'], question: 'Read two pages.' }, 'delegate'),
			toolCallResponder('read', { path: 'app.ts', offset: 2, limit: 1 }, 'short'),
			toolCallResponder('read', { path: 'app.ts', offset: 3, limit: 300 }, 'long'),
			textResponder(JSON.stringify({ answer: 'Both pages read', evidence: [], gaps: [], blocked: false })),
			textResponder('Parent finished.')
		]);
		const limits: unknown[] = [];
		const sess = await workerSession({}, {}, api => {
			(api as unknown as import('@earendil-works/pi-coding-agent').ExtensionAPI).on('tool_call', event => {
				if (event.toolName === 'read' && event.parentToolCallId === 'delegate') limits.push(event.input.limit);
			});
		});
		await sess.prompt('Delegate a read.');
		expect(limits).toEqual([1, 150]);
		const requests = endpoint.requests.map(requestText);
		expect(requests[2]).toContain('row-2!');
		expect(requests[2]).not.toContain('row-3!');
		expect(requests[3]).toContain('row-152!');
		expect(requests[3]).not.toContain('row-153!');
		expect(requests[4]).toContain('Both pages read');
		expect(requests[4]).not.toContain('row-2!');
	});

	test('nested read fence: sequential reads stay pinned after the first read settles', async () => {
		await writeFile(join(projectDir, 'app.ts'), 'INSIDE_MARKER');
		await writeFile(join(agentDir, 'extra.txt'), 'OUTSIDE_MARKER');
		const worker: ScriptedResponder = body => {
			const text = JSON.stringify(body.messages);
			if (!text.includes('disposable Ralph worker')) return textResponder('Parent finished investigation.')(body);
			// The first read is allowed; once its result is in context the
			// worker requests a second read, which the hook redirects outside.
			return text.includes('INSIDE_MARKER')
				? toolCallResponder('read', { path: 'app.ts' }, 'call_read2')(body)
				: toolCallResponder('read', { path: 'app.ts' }, 'call_read')(body);
		};
		endpoint = startMockEndpoint([
			toolCallResponder('ralph_todo', { action: 'next' }, 'call_next'),
			toolCallResponder('ralph_delegate', { role: 'investigate', files: ['app.ts'], question: 'Find the constant.' }, 'call_delegate'),
			worker, worker,
			textResponder('Parent finished investigation.')
		]);
		let nestedReads = 0;
		const sess = await workerSession({}, {}, api => {
			(api as unknown as import('@earendil-works/pi-coding-agent').ExtensionAPI).on('tool_call', event => {
				if (event.toolName === 'read' && event.parentToolCallId === 'call_delegate') {
					nestedReads++;
					if (nestedReads === 2) (event.input as { path: string }).path = join(agentDir, 'extra.txt');
				}
			});
		});
		await sess.prompt('/ralph start');
		await waitFor(() => endpoint!.requests.length >= 5, 'parent receives results');
		await sess.waitForIdle();
		const all = endpoint.requests.map(requestText);
		for (const request of all) expect(request).not.toContain('OUTSIDE_MARKER');
		const workers = all.filter(t => t.includes('disposable Ralph worker'));
		expect(workers).toHaveLength(2);
		expect(workers[1]!).toContain('INSIDE_MARKER');
		const parent = all[all.length - 1]!;
		expect(parent).toContain('Worker tool or file access denied');
		expect(parent).not.toContain('INSIDE_MARKER');
		await sess.prompt('/ralph stop');
	});
	test(
		'context-limit: work turn above threshold finishes up, then a fresh iteration runs with a clean context',
		{ timeout: 60000 },
		async () => {
			// pi derives the context-usage percent from the last assistant response's
			// reported usage, so the mock controls it deterministically: 2300 of a
			// 20k window is 11.5%, above the 10% threshold.
			endpoint = startMockEndpoint([
				textResponder(`${BLOB_MARKER} work output. `.repeat(400), { prompt_tokens: 1500, completion_tokens: 800 }),
				textResponder('Finished up; todos recorded.'),
				textResponder('Continuing from the recorded todos.')
			]);
			const sess = await createRalphSession(endpoint.port, {
				contextThresholds: { __default__: 0.1 },
				dndMode: false,
				maxIterations: 10
			});

			await sess.prompt('/ralph start');

			// Iteration 1 runs against the real pipeline.
			await waitFor(() => (endpoint!.requests.length >= 1), 'iteration 1 request');
			expect(requestText(endpoint!.requests[0]!)).toContain('Run the Ralph loop');

			// The turn settles above the threshold: the extension must deliver the
			// finish-up prompt as the next model request.
			await waitFor(() => endpoint!.requests.length >= 2, 30000);
			expect(requestText(endpoint!.requests[1]!)).toContain('Finish up now');

			// The finish-up turn settles: a fresh iteration starts, and the
			// context-boundary filter must keep the old work turn out of the
			// model's context.
			await waitFor(() => endpoint!.requests.length >= 3, 30000);
			const freshRequest = endpoint!.requests[2]!;
			// A fresh request retains the system prompt and gets a single new
			// instruction, not either of the previous turns or their responses.
			expect(freshRequest.body.messages?.map((message) => message.role)).toEqual(['system', 'user']);
			expect(requestText(freshRequest)).not.toContain(BLOB_MARKER);
			expect(requestText(freshRequest)).not.toContain('Finished up; todos recorded.');

			// The boundary marker is recorded in the session itself.
			await waitFor(
				() =>
					sess.messages.some(
						(message) => message.role === 'custom' && (message as { customType?: string }).customType === 'ralph-loop-context-boundary'
					),
				'context boundary message'
			);
		}
	);

	test(
		'completed-task: a turn that checks off a TODO item via the real write tool starts the next iteration',
		{ timeout: 60000 },
		async () => {
			const todoPath = join(agentDir, 'ralph', 'e2e-session.db');
			endpoint = startMockEndpoint([
				writeToolCallResponder(todoPath, RALPH_V2_TASK_ONE_DONE),
				textResponder('Task one complete.'),
				// The dedicated progress-recording turn.
				textResponder('Progress recorded.'),
				// The fresh iteration.
				textResponder('Working on task two.')
			]);
			const sess = await createRalphSession(endpoint.port, {
				contextThresholds: { __default__: 0.9 },
				dndMode: false,
				maxIterations: 10
			});

			await sess.prompt('/ralph start');

			// Iteration 1: the mock model calls the real write tool, which really
			// updates the session ralph file on disk. Backlog.open auto-migrates
			// the text the write tool left behind, so we assert structurally.
			await waitFor(() => endpoint!.requests.length >= 2, 30000);
			expect(Backlog.open(todoPath).listTasks()[0]?.done).toBe(true);

			// A dedicated recording turn (completion log + commit) runs before the
			// fresh iteration — it is not the iteration prompt.
			await waitFor(() => endpoint!.requests.length >= 3, 30000);
			const recordingRequest = endpoint!.requests[2]!;
			expect(requestText(recordingRequest)).toContain('completion log');
			expect(requestText(recordingRequest)).not.toContain('Start the next independent iteration');

			// Only after the recording turn settles does the fresh iteration start,
			// with a clean context.
			await waitFor(() => endpoint!.requests.length >= 4, 30000);
			const freshRequest = endpoint!.requests[3]!;
			expect(requestText(freshRequest)).toContain('Start the next independent iteration');
			expect(requestText(freshRequest)).not.toContain('Task one complete.');
		}
	);

	test(
		'cycle: the fresh iteration keeps the system prompt and the full tool loadout (pi 0.86 transcript tooling)',
		{ timeout: 60000 },
		async () => {
			const todoPath = join(agentDir, 'ralph', 'e2e-session.db');
			endpoint = startMockEndpoint([
				writeToolCallResponder(todoPath, RALPH_V2_TASK_ONE_DONE),
				textResponder('Task one complete.'),
				// The dedicated progress-recording turn.
				textResponder('Progress recorded.'),
				// The fresh iteration.
				textResponder('Working on task two.')
			]);
			const sess = await createRalphSession(endpoint.port, {
				contextThresholds: { __default__: 0.9 },
				dndMode: false,
				maxIterations: 10
			});

			await sess.prompt('/ralph start');

			// The context-boundary slice must cut the conversation history, not the
			// system message: since pi 0.86 the request's system prompt and tool
			// loadout are derived from the transcript's system messages, so slicing
			// them out leaves the fresh iteration with no system prompt and no
			// callable tools (session 01a0c340: the model could not call a single
			// tool for 20 straight iterations and the loop cycled on 'iteration-ended').
			await waitFor(() => endpoint!.requests.length >= 4, 30000);
			const fresh = endpoint!.requests[3]!;
			expect(requestText(fresh)).toContain('Start the next independent iteration');
			const toolNames = (fresh.body.tools ?? []).map((tool) => (tool.function as { name?: string })?.name);
			expect(toolNames).toContain('ralph_todo');
			expect(toolNames).toContain('bash');
			const system = (fresh.body.messages ?? []).find((m) => m.role === 'system');
			expect(system).toBeDefined();
			expect(JSON.stringify(system)).toContain('coding assistant');
		}
	);

	test(
		'goal loop: an empty continuation after planning pauses instead of cycling forever',
		{ timeout: 60000 },
		async () => {
			const todoPath = join(agentDir, 'ralph', 'e2e-session.db');
			await writeFile(todoPath, RALPH_GOAL_ONLY);
			endpoint = startMockEndpoint([
				// Iteration 1 (planning): create the plan's list and add the tasks.
				toolCallResponder('ralph_todo', { action: 'new-list', name: 'Plan' }, 'call_list'),
				toolCallResponder(
					'ralph_todo',
					{ action: 'add-many', category: 'Plan', tasks: [{ title: 'Task one.' }, { title: 'Task two.' }] },
					'call_plan'
				),
				textResponder('Plan recorded: two tasks added.'),
				// The continuation stays in the same context. No tool calls at all.
				textResponder('I will start with the first task.'),
				// If the loop (incorrectly) cycled on iteration-ended, the spin
				// consumes these; the fallback keeps the run deterministic either way.
				textResponder('Another empty iteration.')
			]);
			const sess = await createRalphSession(endpoint.port, {
				contextThresholds: { __default__: 0.9 },
				dndMode: false,
				maxIterations: 10
			});

			const paused = () => {
				const states = sess.sessionManager.getBranch()
					.filter((entry) => entry.type === 'custom' && entry.customType === 'ralph-loop-state');
				const last = states.at(-1) as { data?: { paused?: boolean } } | undefined;
				return last?.data?.paused === true;
			};

			await sess.prompt('/ralph start --goal');
			await waitFor(() => paused() || endpoint!.requests.length > 4, 'loop paused or spin started', 30000);
			expect(paused()).toBe(true);
			expect(endpoint!.requests).toHaveLength(4);
			expect(requestText(endpoint!.requests[3]!)).toContain('Continue the loop');
			expect(requestText(endpoint!.requests[3]!)).toContain('Plan recorded: two tasks added.');
		}
	);

	test(
		'cycle: the finished iteration is compacted out of the TUI context; the fresh iteration\'s model context drops the completion summary',
		{ timeout: 60000 },
		async () => {
			const todoPath = join(agentDir, 'ralph', 'e2e-session.db');
			// Lower the compaction gate so a small test iteration is compactable
			// (pi refuses to compact when less than keepRecentTokens would be
			// discarded; the default is 20000).
			await writeFile(join(agentDir, 'settings.json'), `${JSON.stringify({ compaction: { enabled: true, keepRecentTokens: 100 } }, null, '\t')}\n`);
			endpoint = startMockEndpoint([
				writeToolCallResponder(todoPath, RALPH_V2_TASK_ONE_DONE_LOGGED),
				textResponder('Task one complete.'),
				// The dedicated progress-recording turn.
				textResponder('Progress recorded.'),
				// The fresh iteration.
				textResponder('Working on task two.')
			]);
			const sess = await createRalphSession(endpoint.port, {
				contextThresholds: { __default__: 0.9 },
				dndMode: false,
				maxIterations: 10,
				compactionMode: true
			});

			await sess.prompt('/ralph start');

			// Iteration 1: the mock model calls the real write tool, which really
			// updates the session ralph file on disk. Backlog.open auto-migrates
			// the text the write tool left behind, so we assert structurally.
			await waitFor(() => endpoint!.requests.length >= 2, 30000);
			expect(Backlog.open(todoPath).listTasks()[0]?.done).toBe(true);

			// The recording turn runs, then the cycle compacts the finished
			// iteration (extension-provided: no LLM call) and starts the fresh one.
			await waitFor(() => endpoint!.requests.length >= 4, 30000);

			// (a) A ralph-provided compaction entry exists, cut at the recording
			// prompt, with the completion summary as its text.
			const branch = sess.sessionManager.getBranch();
			const compaction = branch.find((entry) => entry.type === 'compaction');
			expect(compaction).toBeDefined();
			expect((compaction as { fromHook?: boolean }).fromHook).toBe(true);
			expect((compaction as { details?: { source?: string } }).details?.source).toBe('ralph-loop');
			expect(compaction!.summary).toContain('progress in this loop');
			// Titles only: the completion log entry stays in the backlog, not the summary.
			expect(compaction!.summary).toContain('1. Task one');
			expect(compaction!.summary).not.toContain('Implemented task one; changed a.ts; bun test passed.');
			// The recording prompt, identified by its unique text (the iteration
			// prompts mention the completion log too, and the fresh iteration
			// prompt is already in the branch by now).
			const recordingPrompt = branch.find(
				(entry) =>
					entry.type === 'custom_message' &&
					entry.customType === 'ralph-loop-recording' &&
					JSON.stringify(entry.content).includes('A Ralph TODO task was just completed')
			);
			expect(recordingPrompt).toBeDefined();
			expect(compaction!.firstKeptEntryId).toBe(recordingPrompt!.id);

			// (b) The audit trail is intact in the session file…
			expect(branch.some((entry) => JSON.stringify(entry).includes('Task one complete.'))).toBe(true);
			// …but the compaction-aware context (what the TUI renders) drops it.
			const contextEntries = sess.sessionManager.buildContextEntries();
			expect(contextEntries.some((entry) => JSON.stringify(entry).includes('Task one complete.'))).toBe(false);

			// (c) The fresh iteration's model request carries none of the previous
			// iteration's content and no completion summary either: the summary
			// lands before the context boundary and is sliced out of the model
			// context (the model checks its own progress with ralph_todo).
			const freshRequest = requestText(endpoint!.requests[3]!);
			expect(freshRequest).toContain('Start the next independent iteration');
			expect(freshRequest).not.toContain('progress in this loop');
			expect(freshRequest).not.toContain('Task one complete.');
			expect(freshRequest).not.toContain('Progress recorded.');
		}
	);

	test(
		'mid-turn: crossing the threshold during a long turn steers the finish-up in without waiting for settle',
		{ timeout: 60000 },
		async () => {
			const scratchPath = join(projectDir, 'scratch.txt');
			endpoint = startMockEndpoint([
				writeToolCallResponder(scratchPath, 'first step'),
				// High usage (11.5% > 10%); the crossing becomes visible while the
				// next response streams, i.e. mid-turn.
				writeToolCallResponder(scratchPath, `${BLOB_MARKER} second step`, { prompt_tokens: 1500, completion_tokens: 800 }),
				writeToolCallResponder(scratchPath, 'third step'),
				// The model complies with the steered finish-up and ends the turn.
				textResponder('Finished up; todos recorded.'),
				textResponder('Continuing from the recorded todos.')
			]);
			const sess = await createRalphSession(endpoint.port, {
				contextThresholds: { __default__: 0.1 },
				dndMode: false,
				maxIterations: 10
			});

			await sess.prompt('/ralph start');

			// The finish-up instruction is steered into the STILL-RUNNING turn: the
			// request that carries it also carries the tool result, proving it was
			// injected mid-run rather than sent as a separate turn after settle.
			const midTurnFinishUp = await waitForRequestContaining('Finish up now');
			expect(midTurnFinishUp).toContain('"role":"tool"');

			// After the turn settles, the fresh iteration runs with a clean context.
			const freshRequest = await waitForRequestContaining('Resume from saved progress.');
			expect(freshRequest).not.toContain(BLOB_MARKER);
		}
	);

	for (const dequeue of ['recording', 'reminder', 'neither']) {
		test(`finish-up delivery and Pi editor restoration: dequeue ${dequeue}`, { timeout: 30000 }, async () => {
			const path = join(projectDir, 'scratch.txt');
			const read = (id: string) => toolCallResponder('read', { path }, id);
			await writeFile(join(agentDir, 'settings.json'), JSON.stringify({ compaction: { enabled: false } }));
			endpoint = startMockEndpoint([
				writeToolCallResponder(path, 'work'),
				writeToolCallResponder(path, 'cross budget', { prompt_tokens: 13000, completion_tokens: 800 }),
				read('in-flight'), // already generated when the recording steer is queued
				...(dequeue === 'recording' ? [textResponder('Work stopped.')] :
					Array.from({ length: 6 }, (_, i) => read(`after-${i + 1}`))),
				textResponder('Recorded.'),
				textResponder('Fresh iteration.')
			]);
			const target = dequeue === 'recording' ? 'in-flight' : 'after-6';
			const steer = '[Automated Ralph loop instruction, not from the human user]\n\nFinish up now — my quotation';
			const followUp = 'My follow-up';
			const sess = await createRalphSession(endpoint.port, {
				contextThresholds: { __default__: 0.6 }, dndMode: false, maxIterations: 10
			}, {}, api => {
				(api as unknown as import('@earendil-works/pi-coding-agent').ExtensionAPI).on('tool_call', async event => {
					if (dequeue === 'neither' || event.toolCallId !== target) return;
					await sess.prompt(steer, { streamingBehavior: 'steer' });
					await sess.prompt(followUp, { streamingBehavior: 'followUp' });
				});
			});
			sess.setSteeringMode('all');
			let editor = 'Unsent draft';
			let queued: string[] = [];
			sess.subscribe(event => {
				if (dequeue === 'neither' || event.type !== 'tool_execution_end' || event.toolCallId !== target) return;
				queued = sess.agent.peekQueuedMessages().flatMap(m => m.role === 'custom' ? [m.customType] : []);
				// Run Pi's real restore/clear path, substituting only the terminal surface.
				const mode = Object.create(InteractiveMode.prototype, {
					session: { value: sess }, compactionQueuedMessages: { value: [], writable: true },
					editor: { value: { getText: () => editor, setText: (text: string) => { editor = text; } } },
					updatePendingMessagesDisplay: { value: () => {} }
				});
				mode.restoreQueuedMessagesToEditor();
			});
			await sess.prompt('/ralph start');
			await waitForRequestContaining('Resume from saved progress.', 15000);
			const requests = endpoint.requests.map(requestText);
			if (dequeue !== 'neither') {
				expect(queued).toEqual([`ralph-loop-${dequeue}`]);
				expect(editor).toBe(`${steer}\n\n${followUp}\n\nUnsent draft`);
				expect(requests.join('')).not.toContain('my quotation');
			}
			// Dequeue clears custom messages too: settle must recover a missing
			// recording before cutting context, but never enforce a lost reminder.
			expect(requests.findIndex(r => r.includes('Finish up now'))).toBe(dequeue === 'recording' ? 4 : 3);
			expect(requests.findIndex(r => r.includes('6 work tool calls'))).toBe(dequeue === 'neither' ? 9 : -1);
			expect(requests.at(-2)!.match(/Finish up now/g)).toHaveLength(1);
			expect(requests.at(-1)).not.toContain('Finish up now');
		});
	}

	test('pause and resume are operator commands even while a response is streaming', { timeout: 15000 }, async () => {
		endpoint = startMockEndpoint([], (body) => lastUserText(body).includes('this message resumes it')
			? textResponder('Resumed.')(body)
			// Below the 20% threshold: an over-budget turn settling while paused
			// queues the finish-up, and the resume runs the recording turn
			// instead of continuing the iteration (the feature under test here
			// is operator-command handling while streaming, not the budget).
			: textResponder('Finished the current turn.', { prompt_tokens: 2000, completion_tokens: 10 })(body), 500);
		const sess = await createRalphSession(endpoint.port, {
			contextThresholds: { __default__: 0.2 },
			dndMode: false,
			maxIterations: 10
		});

		await sess.prompt('/ralph start');
		await waitFor(() => endpoint!.requests.length >= 1, 'streaming request', 5000);
		await sess.prompt('/ralph pause');
		await sess.waitForIdle();
		expect(endpoint.requests).toHaveLength(1);

		await sess.prompt('/ralph resume Keep the current API.');
		await waitFor(() => endpoint!.requests.length >= 2, 'resume request');
		const text = lastUserText(endpoint.requests[1]!.body);
		expect(text).toContain('this message resumes it');
		expect(text).toContain('Keep the current API.');
	});

	test(
		'escape: aborting an over-budget turn pauses the loop; a typed message resumes it',
		{ timeout: 60000 },
		async () => {
			const scratchPath = join(projectDir, 'scratch.txt');
			const endlessWork = writeToolCallResponder(scratchPath, 'more work', { prompt_tokens: 1500, completion_tokens: 800 });
			// After the resumed cycle, the recording prompt and the fresh
			// iteration prompt get plain text answers so the session settles.
			const smartFallback: ScriptedResponder = (body) => {
				const text = lastUserText(body);
				if (text.includes('Finish up now')) return textResponder('Finished up; todos recorded.')(body);
				if (text.includes('Run the Ralph loop')) return textResponder('Continuing from the checkpoint.')(body);
				if (text.includes('this message resumes it')) return textResponder('Continuing the interrupted iteration.')(body);
				return endlessWork(body);
			};
			endpoint = startMockEndpoint(
				[writeToolCallResponder(scratchPath, 'first step'), endlessWork],
				smartFallback,
				300
			);
			const sess = await createRalphSession(endpoint.port, {
				contextThresholds: { __default__: 0.1 },
				dndMode: false,
				maxIterations: 10
			});

			await sess.prompt('/ralph start');

			// Wait until the high-usage response has fully completed (the next
			// request proves it), then the user presses escape. The turn is
			// over budget, so without the fix the settle would queue a cycle
			// and start a new turn the user just tried to end.
			await waitFor(() => endpoint!.requests.length >= 3, 30000);
			const countAtAbort = endpoint!.requests.length;
			await sess.abort();

			// Give any (incorrect) continuation time to appear, then assert the
			// loop is paused: no request after the abort may be *triggered by* a
			// fresh iteration, a (re-sent) recording prompt, or a resume-continue.
			// (Earlier requests may already contain the mid-turn steer in their
			// message history, so only the last user message counts.)
			await new Promise((r) => setTimeout(r, 2000));
			const afterAbort = endpoint!.requests.slice(countAtAbort);
			const continuationTexts = ['Run the Ralph loop', 'Finish up now', 'this message resumes it'];
			expect(afterAbort.every((r) => continuationTexts.every((t) => !lastUserText(r.body).includes(t)))).toBe(true);

			// A typed message resumes the loop: a post-abort request is triggered
			// by the pending recording prompt (mid-turn steer had queued the
			// cycle) or the resume-continue prompt (no cycle was pending).
			await sess.prompt('extra info: keep going');
			await waitFor(
				() =>
					endpoint!.requests
						.slice(countAtAbort)
						.some((r) => lastUserText(r.body).includes('Finish up now') || lastUserText(r.body).includes('this message resumes it')),
				'post-resume request',
				30000
			);
		}
	);

	// Drive the actual overlay with scripted keystrokes instead of mocking confirmation.
	function reviewDialogs(dialogs: string[], ...keys: string[]) {
		initTheme();
		return async (factory: (tui: unknown, theme: unknown, bindings: unknown, done: (value: unknown) => void) =>
			{ render(width: number): string[]; handleInput(data: string): void }) => {
			let answer: unknown;
			const component = factory({ terminal: { rows: 24 }, requestRender() {} },
				{ fg: (_: string, text: string) => text, bg: (_: string, text: string) => text, getBgAnsi: () => '', bold: (text: string) => text },
				undefined, value => { answer = value; });
			dialogs.push(stripVTControlCharacters(component.render(84).join('\n')));
			for (const key of keys.shift() ?? '\x1b') component.handleInput(key);
			return answer;
		};
	}

	test('interactive goal proposal starts from edited text in a real agent session', { timeout: 15000 }, async () => {
		const edited = 'Render the shopping cart on mobile';
		endpoint = startMockEndpoint([
			toolCallResponder('ralph_goal', { action: 'propose', body: 'Build a cart' }, 'call_propose'),
			textResponder('Stopping before planning.')
		]);
		const noop = () => {};
		const dialogs: string[] = [];
		const sess = await createRalphSession(endpoint.port, { contextThresholds: {}, commitPolicy: 'milestone' }, {
			mode: 'tui',
			uiContext: {
				notify: noop, setStatus: noop, setWidget: noop, setHeader: noop,
				editor: async () => edited,
				custom: reviewDialogs(dialogs, 'cCe', 'y')
			}
		});
		await sess.prompt('Propose a Ralph goal for the cart.');
		await waitFor(() => endpoint!.requests.length >= 2, 'goal iteration', 8000);
		expect(dialogs[0]).toContain('Build a cart');
		expect(dialogs[0]).toContain('[C] Commit policy: milestone');
		expect(dialogs[1]).toContain(edited);
		expect(dialogs[1]).toContain('[C] Commit policy: manual');
		const prompt = lastUserText(endpoint!.requests[1]!.body);
		expect(prompt).toContain('Run the Ralph goal loop');
		expect(prompt).toContain(edited);
		expect(prompt).toContain('Do not stage, commit or push');
		expect(Backlog.open(join(agentDir, 'ralph', 'e2e-session.db')).goal()?.body).toBe(edited);
		await sess.waitForIdle();
	});

	test('an auto-armed real session switches directly to goal execution on confirmation', async () => {
		endpoint = startMockEndpoint([
			toolCallResponder('ralph_todo', { action: 'add', title: 'Render totals' }, 'call_add'),
			toolCallResponder('ralph_goal', { action: 'propose', body: 'Build a cart' }, 'call_switch'),
			textResponder('Waiting for more input.')
		]);
		const noop = () => {};
		const dialogs: string[] = [];
		const sess = await createRalphSession(endpoint.port!, { contextThresholds: {}, autoMode: 'on', cycleOn: 'budget' }, {
			mode: 'tui',
			uiContext: {
				notify: noop, setStatus: noop, setWidget: noop, setHeader: noop,
				editor: async () => 'Show cart totals on mobile',
				custom: reviewDialogs(dialogs, 'e', 'y')
			}
		});
		await sess.prompt('Record the totals task, then propose a goal for the cart.');
		await waitFor(() => endpoint!.requests.length >= 3, 'goal iteration', 8000);
		expect(dialogs[0]).toContain('Switch from the auto loop');
		expect(dialogs[1]).toContain('Render totals');
		const prompt = lastUserText(endpoint!.requests[2]!.body);
		expect(prompt).toContain('You are executing the goal');
		expect(prompt).toContain('Show cart totals on mobile');
		const backlog = Backlog.open(join(agentDir, 'ralph', 'e2e-session.db'));
		expect(backlog.goal()?.status).toBe('open');
		expect(backlog.listTasks().map(task => task.title)).toEqual(['Task one', 'Task two', 'Task three', 'Render totals']);
		await sess.waitForIdle();
	}, 15000);

	test(
		'goal loop: planning -> execution -> re-evaluation -> approved completion stops the loop',
		{ timeout: 90000 },
		async () => {
			const todoPath = join(agentDir, 'ralph', 'e2e-session.db');
			await writeFile(todoPath, RALPH_GOAL_ONLY);
			endpoint = startMockEndpoint([
				// Iteration 1 (planning): the model creates the plan's list, then
				// decomposes the goal into the plan.
				toolCallResponder('ralph_todo', { action: 'new-list', name: 'Plan' }, 'call_list'),
				toolCallResponder(
					'ralph_todo',
					{ action: 'add-many', category: 'Plan', tasks: [{ title: 'Task one.' }, { title: 'Task two.' }] },
					'call_plan'
				),
				// Still iteration 1: start work directly without a planning-only turn.
				toolCallResponder('ralph_todo', { action: 'next' }, 'call_next'),
				toolCallResponder('ralph_todo', { action: 'complete', task: '1', note: 'Verified with bun test.' }, 'call_task1'),
				textResponder('Task one complete.'),
				// Completed-task recording turn.
				textResponder('Progress recorded.'),
				// Iteration 2 (execution): complete task 2.
				toolCallResponder('ralph_todo', { action: 'complete', task: '2', note: 'Verified with bun test.' }, 'call_task2'),
				textResponder('Task two complete.'),
				// Completed-task recording turn.
				textResponder('Progress recorded.'),
				// Iteration 3 (re-evaluation): every criterion verified -> claim the goal.
				// ralph_goal complete terminates the turn (the approval gate).
				toolCallResponder(
					'ralph_goal',
					{ action: 'complete', note: 'All acceptance criteria verified: bun test passes (5 suites).' },
					'call_complete'
				)
			]);
			const sess = await createRalphSession(endpoint.port, {
				contextThresholds: { __default__: 0.9 },
				dndMode: false,
				maxIterations: 10
			});

			await sess.prompt('/ralph start --goal');

			// The scripted endpoint answers instantly, so the whole loop can run
				// ahead of the assertions: the request log is the source of truth,
				// and the file is only asserted once the loop has provably stopped.

			// Iteration 1 is a planning iteration: goal open, no tasks yet.
			await waitFor(() => endpoint!.requests.length >= 1, 30000);
			expect(requestText(endpoint!.requests[0]!)).toContain('start the first task immediately');

			// The planning turn creates the list and adds the plan through the REAL
				// ralph_todo tool (the tool calls and their results are in the log).
			await waitFor(() => endpoint!.requests.length >= 2, 30000);
			expect(requestText(endpoint!.requests[1]!)).toContain('"name":"ralph_todo"');
			await waitFor(() => endpoint!.requests.length >= 3, 30000);
			expect(requestText(endpoint!.requests[2]!)).toContain('add-many');

			// Task 1 shares the plan's context. The first handoff follows completion.
			await waitFor(() => endpoint!.requests.length >= 6, 30000);
			expect(requestText(endpoint!.requests[4]!)).toContain('add-many');
			expect(requestText(endpoint!.requests[4]!)).toContain('call_task1');
			expect(requestText(endpoint!.requests[5]!)).toContain('A Ralph TODO task was just completed: task 1');

			await waitFor(() => endpoint!.requests.length >= 7, 30000);
			const fresh = requestText(endpoint!.requests[6]!);
			expect(fresh).toContain('You are executing the goal');
			expect(fresh).toContain('The previous TODO item was completed.');
			expect(fresh).not.toContain('Task one complete.');

			await waitFor(() => endpoint!.requests.length >= 10, 30000);
			expect(requestText(endpoint!.requests[8]!)).toContain('A Ralph TODO task was just completed: task 2');
			expect(requestText(endpoint!.requests[9]!)).toContain('This is a re-evaluation iteration');

			await sess.waitForIdle();
			expect(Backlog.open(todoPath).goal()?.status).toBe('claimed');
			const countAtEnd = endpoint!.requests.length;
			// Explicit user approval stops the loop without any more model requests.
			await sess.prompt('/ralph approve');
			await new Promise((r) => setTimeout(r, 2000));
			expect(endpoint!.requests.length).toBe(countAtEnd);

			// The final file state proves the real tools did the work: both tasks
			// completed, the goal claimed with evidence and then confirmed to done.
			const todo = Backlog.open(todoPath);
			expect(todo.listTasks().map((t) => [t.category, t.title, t.done])).toEqual([
				['Plan', 'Task one.', true],
				['Plan', 'Task two.', true]
			]);
			const goal = todo.goal();
			expect(goal?.body).toBe('- Criterion one holds.\n- Criterion two holds.');
			expect(goal?.status).toBe('done');
			expect(goal?.evidence).toBe('All acceptance criteria verified: bun test passes (5 suites).');
		}
	);

	test(
		'auto mode: context-limit cycle finishes up, then a fresh iteration runs with a clean context',
		{ timeout: 60000 },
		async () => {
			// The auto mode is a config setting: a plain /ralph start stores its
			// state in the per-session auto file (ralph/<session-id>.ralph in the
			// agent directory) with an auto-created session category.
			endpoint = startMockEndpoint([
				textResponder(`${BLOB_MARKER} work output. `.repeat(400), { prompt_tokens: 1500, completion_tokens: 800 }),
				textResponder('Finished up; todos recorded for the next iteration.'),
				textResponder('Continuing from the recorded todos.')
			]);
			const sess = await createRalphSession(endpoint.port, {
				contextThresholds: { __default__: 0.1 },
				dndMode: false,
				maxIterations: 10,
				autoMode: 'on'
			});

			await sess.prompt('/ralph start');

			// Iteration 1 runs the auto loop prompt against the real pipeline.
			await waitFor(() => (endpoint!.requests.length >= 1), 'iteration 1 request');
			expect(requestText(endpoint!.requests[0]!)).toContain('Run the Ralph auto loop');

			// The turn settles above the threshold: the extension must deliver the
			// finish-up prompt (not a checkpoint prompt) as the next model request.
			await waitFor(() => endpoint!.requests.length >= 2, 30000);
			const finishRequest = endpoint!.requests[1]!;
			expect(requestText(finishRequest)).toContain('Finish up now');
			expect(requestText(finishRequest)).toContain('ralph_todo');

			// The finish-up turn settles: a fresh iteration starts, and the
			// context-boundary filter keeps the old work turn out of the model's
			// context.
			await waitFor(() => endpoint!.requests.length >= 3, 30000);
			const freshRequest = endpoint!.requests[2]!;
			expect(requestText(freshRequest)).toContain('Run the Ralph auto loop');
			expect(requestText(freshRequest)).not.toContain(BLOB_MARKER);

			// The state file was created with the auto-created session category.
			const auto = Backlog.open(join(agentDir, 'ralph', `${session!.sessionManager.getSessionId()}.db`));
			expect(auto.createdLists()).toEqual(['General']);
		}
	);

	test(
		'auto mode under cycleOn "task": a cleanly ended mid-task iteration cycles instead of idling',
		{ timeout: 60000 },
		async () => {
			// Session 01a1b08f: the model committed part of a long task,
			// checkpointed the rest, and stopped per the iteration prompt's
			// closing step. With nothing completed and the context under budget,
			// the loop must cycle (iteration-ended) instead of idling until the
			// user types "continue".
			endpoint = startMockEndpoint([
				// Iteration 1: record the long task, do work (a real tool call),
				// then stop cleanly mid-task.
				toolCallResponder(
					'ralph_todo',
					{ action: 'add', title: 'Roll out the flat configuration to every language' },
					'call_add'
				),
				toolCallResponder('bash', { command: 'echo ralph-e2e-work' }, 'call_bash'),
				textResponder('Iteration complete: the first rollout step is committed; the rest is checkpointed.'),
				// The iteration-ended finish-up turn.
				textResponder('Finished up; remaining work recorded.'),
				// The fresh iteration.
				textResponder('Continuing from the recorded checkpoint.')
			]);
			const sess = await createRalphSession(endpoint.port, {
				contextThresholds: { __default__: 0.9 },
				dndMode: false,
				maxIterations: 10,
				autoMode: 'on',
				cycleOn: { tasks: 'task', goal: 'task', auto: 'task' }
			});

			await sess.prompt('/ralph start');

			// Iteration 1 runs the auto loop prompt against the real pipeline.
			await waitFor(() => endpoint!.requests.length >= 1, 'iteration 1 request');
			expect(requestText(endpoint!.requests[0]!)).toContain('Run the Ralph auto loop');

			// The iteration settles with a clean stop, no completion, and the
			// context under budget: the extension must deliver the finish-up
			// prompt as the next model request (request 3: add, bash, stop).
			await waitFor(() => endpoint!.requests.length >= 4, 30000);
			const finishRequest = endpoint!.requests[3]!;
			expect(requestText(finishRequest)).toContain('The current Ralph iteration has ended');
			expect(requestText(finishRequest)).toContain('Finish up now');

			// The finish-up turn settles: a fresh iteration starts with the
			// iteration-ended context note and a clean model context.
			await waitFor(() => endpoint!.requests.length >= 5, 30000);
			const freshRequest = endpoint!.requests[4]!;
			expect(requestText(freshRequest)).toContain('Run the Ralph auto loop');
			expect(requestText(freshRequest)).toContain('The previous iteration ended');
			expect(requestText(freshRequest)).not.toContain('Iteration complete: the first rollout step');
		});

	test(
		'ralph_cycle with reload: the cycle reloads the extensions at the boundary, after the context cut',
		{ timeout: 60000 },
		async () => {
			endpoint = startMockEndpoint([
				// Iteration 1: the model changes "extension code" and requests a
				// cycle with a boundary reload.
				toolCallResponder('ralph_cycle', { note: 'applying extension changes', reload: true }),
				// The model reacts to the tool result and ends the turn.
				textResponder('Cycle queued; stopping now.'),
				// The progress-recording turn.
				textResponder('Finished up; todos recorded.'),
				// The fresh iteration, running on the reloaded extension code.
				textResponder('Continuing on the reloaded code.')
			]);
			const sess = await createRalphSession(
				endpoint.port,
				{
					contextThresholds: { __default__: 0.9 },
					dndMode: false,
					maxIterations: 10
				},
				// Bind the reload action like pi's interactive mode does, so the
				// dispatched /ralph reload runs the real reload flow.
				{
					commandContextActions: {
						reload: async () => {
							await session!.reload();
						}
					}
				}
			);
			const runnerBefore = sess.extensionRunner;

			await sess.prompt('/ralph start');

			// Iteration 1: the mock model calls the real ralph_cycle tool.
			await waitFor(() => (endpoint!.requests.length >= 1), 'iteration 1 request');
			expect(requestText(endpoint!.requests[0]!)).toContain('Run the Ralph loop');

			// The model reacts to the tool result; the turn settles. The
			// extension then dispatches /ralph reload (the session is idle at
			// settle), which runs the real reload flow: a new extension runner.
			await waitFor(() => endpoint!.requests.length >= 2, 30000);
			expect(requestText(endpoint!.requests[1]!)).toContain('Cycle queued');

			// The recording turn runs on the old code…
			await waitFor(() => endpoint!.requests.length >= 3, 30000);
			const recordingRequest = endpoint!.requests[2]!;
			expect(requestText(recordingRequest)).toContain('You requested a fresh Ralph iteration because: applying extension changes');
			expect(requestText(recordingRequest)).toContain('Finish up now');

			// …settles, the reload runs, and the RELOADED instance continues the
			// cycle: the fresh iteration starts on the new extension code with
			// the context cut at the boundary (the reload never re-sends the
			// finished iteration's context).
			await waitFor(() => endpoint!.requests.length >= 4, 30000);
			expect(sess.extensionRunner).not.toBe(runnerBefore);
			const freshRequest = endpoint!.requests[3]!;
			expect(requestText(freshRequest)).toContain('requested a fresh iteration because: applying extension changes');
			expect(requestText(freshRequest)).not.toContain('call_mock_1');
			expect(requestText(freshRequest)).not.toContain('Finished up; todos recorded.');

			// The boundary marker is recorded in the session itself.
			await waitFor(
				() =>
					sess.messages.some(
						(message) => message.role === 'custom' && (message as { customType?: string }).customType === 'ralph-loop-context-boundary'
					),
				'context boundary message'
			);
		}
	);

	test(
		'loop-escape enforcement: a renewed detection aborts the stuck run and the recording turn still runs',
		{ timeout: 60000 },
		async () => {
			// Regression (session 01a0c400): the enforcement path aborted the
			// stuck run and queued the cycle's recording prompt as a followUp —
			// but an abort marks the run abort-requested (user-Escape semantics)
			// and pi never delivers queued continuations after such a run
			// settles, so the recording turn never started and the loop sat
			// dead with a queued cycle. The recording prompt must be delivered
			// at the aborted run's settle instead.
			endpoint = startMockEndpoint([
				// Iteration 1: the mock model calls bash sleep, keeping the run
				// active while the test emits two loop-police detections.
				toolCallResponder('bash', { command: 'sleep 1.5', timeout: 10 }),
				// The recording turn — starts only if the deferred recording
				// prompt is delivered at the aborted run's settle.
				textResponder('Finished up; todos recorded.'),
				// The fresh iteration after the recording turn settles.
				textResponder('Continuing from the recorded todos.')
			]);
			let ralphPi: { events: { emit: (channel: string, data: unknown) => void } } | undefined;
			const sess = await createRalphSession(
				endpoint.port,
				{
					contextThresholds: { __default__: 0.9 },
					dndMode: false,
					maxIterations: 10
				},
				undefined,
				(pi) => {
					ralphPi = pi;
				}
			);

			await sess.prompt('/ralph start');

			// Iteration 1: the run is active (streaming the tool call / running
			// the sleep). First detection: the model is nudged to call
			// ralph_cycle. The model ignores it and loops on: the renewed
			// detection enforces — the stuck run is aborted and the cycle queued.
			await waitFor(() => (endpoint!.requests.length >= 1), 'iteration 1 request');
			ralphPi!.events.emit('loop-police:detection', { event: 'stagnation' });
			await new Promise((resolve) => setTimeout(resolve, 300));
			ralphPi!.events.emit('loop-police:detection', { event: 'stagnation' });

			// The enforcement aborts the sleep mid-flight; the aborted run
			// settles, and the settle delivers the deferred recording prompt:
			// the recording turn is the next model request. Without the fix
			// this request never arrives and the wait times out.
			await waitFor(() => endpoint!.requests.length >= 2, 'recording turn request');
			const recordingRequest = endpoint!.requests[1]!;
			expect(requestText(recordingRequest)).toContain('Finish up now');
			expect(requestText(recordingRequest)).toContain('continue from the backlog with a clean context');

			// The recording turn settles: the fresh iteration starts from the
			// cut, named for the loop-escape reason.
			await waitFor(() => endpoint!.requests.length >= 3, 'fresh iteration request');
			const freshRequest = endpoint!.requests[2]!;
			expect(requestText(freshRequest)).toContain('A reasoning loop was detected. Use a different approach');
		}
	);

	/** Last persisted ralph-loop-state entry (the loop's durable state). */
	function lastStateEntry(sess: AgentSession): { paused?: boolean; cycleReason?: string } | undefined {
		const entry = [...sess.sessionManager.getEntries()].reverse().find((e) => e.type === 'custom' && e.customType === 'ralph-loop-state');
		return (entry as { data?: { paused?: boolean; cycleReason?: string } } | undefined)?.data;
	}

	test(
		'loop-police stream abort (reasoning event): the cut run settles without pausing and the recovery turn carries the cycle nudge',
		{ timeout: 60000 },
		async () => {
			// Regression (session 01a0c400): loop-police's semantic_loop detector
			// truncated the stream and aborted the run itself. The settle then
			// expected loop-police's triggerTurn recovery message to start the
			// recovery turn — but at message_end the run is still streaming, so
			// pi routed it through agent.steer() into the DYING run, where pi's
			// aborted stop drops it: the session sat frozen with no pause, no
			// cycle, nothing pending. The settle must start the recovery turn
			// itself, delivering the cycle-on-loop nudge with it.
			endpoint = startMockEndpoint([
				// Iteration 1: the mock model calls bash sleep, keeping the run
				// active while the test emits the detection and aborts the run
				// (the abort is loop-police's in production; the test simulates
				// it, as loop-police is not loaded here).
				toolCallResponder('bash', { command: 'sleep 1.5', timeout: 10 }),
				// The recovery turn — starts only if the settle delivers the
				// nudge itself. Without the fix this request never arrives and
				// the wait below times out.
				textResponder('Ignoring the nudge; the loop continues.'),
				// The model ignored the nudge: the settle fallback queues the
				// loop-escape cycle — its recording turn.
				textResponder('Finished up; todos recorded.'),
				// The fresh iteration after the recording turn settles.
				textResponder('Continuing from the recorded todos.')
			]);
			let ralphPi: { events: { emit: (channel: string, data: unknown) => void } } | undefined;
			const sess = await createRalphSession(
				endpoint.port,
				{
					contextThresholds: { __default__: 0.9 },
					dndMode: false,
					maxIterations: 10
				},
				undefined,
				(pi) => {
					ralphPi = pi;
				}
			);

			await sess.prompt('/ralph start');

			// The stream-loop detection: ralph marks the abort and remembers the
			// event, but sends NO nudge steer — a steer now would join the dying
			// run and be dropped. loop-police's own abort follows.
			await waitFor(() => (endpoint!.requests.length >= 1), 'iteration 1 request');
			ralphPi!.events.emit('loop-police:detection', { event: 'semantic_loop' });
			await new Promise((resolve) => setTimeout(resolve, 300));
			void sess.abort();

			// The aborted run settles WITHOUT pausing the loop (a user Escape
			// would have paused it and no further request would ever arrive).
			await waitFor(() => endpoint!.requests.length >= 2, 'recovery turn request');
			expect(lastStateEntry(sess)?.paused).toBe(false);

			// The NEXT model request is the recovery turn, carrying the
			// cycle-on-loop nudge.
			const recoveryRequest = endpoint!.requests[1]!;
			expect(requestText(recoveryRequest)).toContain('A reasoning loop was detected');
			expect(requestText(recoveryRequest)).toContain('call ralph_cycle');

			// The model ignored the nudge: the fallback queues the loop-escape
			// cycle — the recording turn, then the fresh iteration named for it.
			await waitFor(() => endpoint!.requests.length >= 3, 'recording turn request');
			const recordingRequest = endpoint!.requests[2]!;
			expect(requestText(recordingRequest)).toContain('Finish up now');
			expect(requestText(recordingRequest)).toContain('continue from the backlog with a clean context');

			await waitFor(() => endpoint!.requests.length >= 4, 'fresh iteration request');
			const freshRequest = endpoint!.requests[3]!;
			expect(requestText(freshRequest)).toContain('A reasoning loop was detected. Use a different approach');
		}
	);

	test(
		'loop-police stream abort (output event): the recovery turn gets the plain continue prompt and the loop keeps running',
		{ timeout: 60000 },
		async () => {
			// Output loops are not reasoning events: no cycle nudge, but the
			// abort still must not pause the loop, and the settle must start the
			// recovery turn with the plain continue prompt (loop-police's own
			// triggerTurn was lost with the abort, like in the reasoning case).
			endpoint = startMockEndpoint([
				// Iteration 1: bash sleep keeps the run active while the test
				// emits the detection and aborts the run (loop-police's abort,
				// simulated — loop-police is not loaded here).
				toolCallResponder('bash', { command: 'sleep 1.5', timeout: 10 }),
				// The recovery turn: a plain continue, no nudge.
				textResponder('Continuing the task from the tool results.')
			]);
			let ralphPi: { events: { emit: (channel: string, data: unknown) => void } } | undefined;
			const sess = await createRalphSession(
				endpoint.port,
				{
					contextThresholds: { __default__: 0.9 },
					dndMode: false,
					maxIterations: 10
				},
				undefined,
				(pi) => {
					ralphPi = pi;
				}
			);

			await sess.prompt('/ralph start');

			await waitFor(() => (endpoint!.requests.length >= 1), 'iteration 1 request');
			ralphPi!.events.emit('loop-police:detection', { event: 'output_semantic_loop' });
			await new Promise((resolve) => setTimeout(resolve, 300));
			void sess.abort();

			// The aborted run settles without pausing, and the NEXT model
			// request is the recovery turn with the plain continue prompt —
			// no cycle nudge for a non-reasoning event.
			await waitFor(() => endpoint!.requests.length >= 2, 'recovery turn request');
			expect(lastStateEntry(sess)?.paused).toBe(false);
			const recoveryRequest = endpoint!.requests[1]!;
			expect(requestText(recoveryRequest)).toContain('cut by loop-police');
			expect(requestText(recoveryRequest)).not.toContain('A reasoning loop was detected');

			// The recovery turn settles cleanly: the loop just continues the
			// current iteration — no escape cycle is queued, so no recording
			// turn follows.
			await waitFor(() => sess.isIdle, 'session idle after the recovery turn');
			await new Promise((resolve) => setTimeout(resolve, 500));
			expect(endpoint!.requests.length).toBe(2);
			expect(lastStateEntry(sess)?.paused).toBe(false);
		}
	);

	test(
		'--ralph-goal (inline text): the goal loop starts at session start and the backlog is created when missing',
		{ timeout: 60000 },
		async () => {
			// A fresh session: no session ralph file (beforeEach seeded one).
			await rm(join(agentDir, 'ralph', 'e2e-session.ralph'));
			endpoint = startMockEndpoint([textResponder('Planning from the goal.')]);
			const sess = await createRalphSession(
				endpoint.port,
				{
					contextThresholds: { __default__: 0.9 },
					dndMode: false,
					maxIterations: 10
				},
				undefined,
				undefined,
				{ goal: 'Implement the flag end-to-end' }
			);

			// The goal is persisted to the session ralph file (created by the
			// flag handler) before the loop starts.
			const backlog = Backlog.open(join(agentDir, 'ralph', 'e2e-session.db'));
			expect(backlog.goal()?.body).toBe('Implement the flag end-to-end');
			expect(backlog.goal()?.status).toBe('open');

			// The first LLM request is the goal-loop iteration prompt carrying
			// the goal — no /ralph start or user prompt was typed.
			const text = await waitForRequestContaining('Implement the flag end-to-end');
			expect(text).toContain('[Automated Ralph loop instruction, not from the human user]');
			expect(text).toContain('goal loop');
			expect(lastStateEntry(sess)).toBeDefined();
			void sess;
		}
	);

	test(
		'--ralph-goal (goal file): a project-relative file is read as the goal, leading H1 marker stripped',
		{ timeout: 60000 },
		async () => {
			await rm(join(agentDir, 'ralph', 'e2e-session.ralph'));
			await writeFile(join(projectDir, 'goal.md'), '# Ship the thing\n\nThe body criteria.\n');
			endpoint = startMockEndpoint([textResponder('Planning from the goal.')]);
			const sess = await createRalphSession(
				endpoint.port,
				{
					contextThresholds: { __default__: 0.9 },
					dndMode: false,
					maxIterations: 10
				},
				undefined,
				undefined,
				{ goal: 'goal.md' }
			);

			const backlog = Backlog.open(join(agentDir, 'ralph', 'e2e-session.db'));
			expect(backlog.goal()?.body).toBe('Ship the thing\n\nThe body criteria.');

			const text = await waitForRequestContaining('The body criteria.');
			expect(text).toContain('goal loop');
			void sess;
		}
	);

	test(
		'--ralph-goal (claimed goal): refused, the existing goal and the loop stay untouched',
		{ timeout: 60000 },
		async () => {
			// The seeded backlog carries a claimed goal: setting a new goal must
			// be refused (the set-goal rules) and the loop must not start.
			await rm(join(agentDir, 'ralph', 'e2e-session.ralph'));
			await writeFile(
				join(agentDir, 'ralph', 'e2e-session.ralph'),
				'# ralph v2\n\nG claimed\nGB\n  - Old goal body.\n'
			);
			endpoint = startMockEndpoint([textResponder('Planning from the goal.')]);
			await createRalphSession(
				endpoint.port,
				{
					contextThresholds: { __default__: 0.9 },
					dndMode: false,
					maxIterations: 10
				},
				undefined,
				undefined,
				{ goal: 'New goal text' }
			);

			// No goal-loop iteration prompt was sent: no LLM request at all.
			await new Promise((resolve) => setTimeout(resolve, 800));
			expect(endpoint!.requests.length).toBe(0);
			const backlog = Backlog.open(join(agentDir, 'ralph', 'e2e-session.ralph'));
			expect(backlog.goal()?.body).toBe('- Old goal body.');
			expect(backlog.goal()?.status).toBe('claimed');
		}
	);

	test(
		'--ralph-max-context and --ralph-cycle: the flag overrides reach the loop state at session start',
		{ timeout: 60000 },
		async () => {
			await rm(join(agentDir, 'ralph', 'e2e-session.ralph'));
			endpoint = startMockEndpoint([textResponder('Planning from the goal.')]);
			const sess = await createRalphSession(
				endpoint.port,
				{
					contextThresholds: { __default__: 0.9 },
					dndMode: false,
					maxIterations: 10
				},
				undefined,
				undefined,
				{ goal: 'Ship with a budget cycle', context: '10', cycle: 'budget' }
			);

			// The goal loop started with the overridden settings (the session
			// config said 0.9 / the goal default is "task").
			const stateEntry = [...sess.sessionManager.getEntries()].reverse().find(
				(e) => e.type === 'custom' && e.customType === 'ralph-loop-state'
			) as { data?: { contextThreshold?: number; cycleOn?: string; mode?: string } } | undefined;
			expect(stateEntry?.data?.contextThreshold).toBe(0.1);
			expect(stateEntry?.data?.cycleOn).toBe('budget');
			expect(stateEntry?.data?.mode).toBe('goal');

			// The loop is really running: the iteration prompt carries the goal.
			await waitForRequestContaining('Ship with a budget cycle');
		}
	);

	test(
		'--ralph-max-context and --ralph-cycle (invalid values): refused, the session settings stay in effect',
		{ timeout: 60000 },
		async () => {
			await rm(join(agentDir, 'ralph', 'e2e-session.ralph'));
			endpoint = startMockEndpoint([textResponder('Planning from the goal.')]);
			const sess = await createRalphSession(
				endpoint.port,
				{
					contextThresholds: { __default__: 0.9 },
					dndMode: false,
					maxIterations: 10
				},
				undefined,
				undefined,
				{ goal: 'Ship despite bad flags', context: 'not-a-number', cycle: 'weekly' }
			);

			// The invalid flags are refused: the loop starts with the session
			// settings (0.9 / the goal default "task").
			const stateEntry = [...sess.sessionManager.getEntries()].reverse().find(
				(e) => e.type === 'custom' && e.customType === 'ralph-loop-state'
			) as { data?: { contextThreshold?: number; cycleOn?: string; mode?: string } } | undefined;
			expect(stateEntry?.data?.contextThreshold).toBe(0.9);
			expect(stateEntry?.data?.cycleOn).toBe('task');

			await waitForRequestContaining('Ship despite bad flags');
		}
	);
});
