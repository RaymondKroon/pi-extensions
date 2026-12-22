import type { AgentToolUpdateCallback } from '@earendil-works/pi-agent-core';
import type { ExtensionAPI, ExtensionContext, ExtensionToolContext, Skill } from '@earendil-works/pi-coding-agent';
import { Text, truncateToWidth, visibleWidth } from '@earendil-works/pi-tui';
import { Type, type Static } from 'typebox';
import { ApprovalBarrier, type Answer } from './worker-approvals.ts';
import { Backlog } from './backlog.ts';
import { workerMode, snapshot, taskScope, type ParentState } from './worker-assignment.ts';
import { batchPrefix } from './worker-batch.ts';
import { SlotCancelled, WorkerPool, type LaunchCounts, type Slot } from './delegation.ts';
import { resolveWorkerModel, type DelegationSettings } from './delegation-settings.ts';
import { toolIssue, permissionBash, permissionCreate, permissionEdit, permissionReader } from './worker-read.ts';
import { Candidates, prepareImplementation } from './worker-candidates.ts';
import { checkCandidate, checkout, type Candidate } from './worker-patches.ts';
import { assignmentText, runWorker, type Assignment, type Selection, type WorkerResult } from './worker-runner.ts';
import { WorkerMonitor, usageLabel } from './worker-monitor.ts';
import { workerTerminalText, type WorkerTranscript } from './worker-transcripts.ts';

export const DELEGATE = 'ralph_delegate';

const readExample = '{"role":"review","question":"Check empty input handling.","files":["src/parser.ts"]}';
const work = {
	role: Type.Union([Type.Literal('investigate'), Type.Literal('review'), Type.Literal('implement')], {
		description: 'Required to run. For investigate/review send only role, question and files per worker.'
	}),
	question: Type.String({ minLength: 1, maxLength: 2000, description: 'Required to run. Focused question and relevant constraints, not a task ID.' }),
	files: Type.Array(Type.String({ minLength: 1, maxLength: 512 }), {
		maxItems: 16, description: 'Required to run. List 1–16 exact workspace-relative text paths. No dotfiles or hidden directories. Only implement may use [] with writes.'
	}),
	writes: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 512 }), {
		minItems: 1, maxItems: 16, description: 'Required for implement only. Exact workspace-relative text files allowed to change or create.'
	})),
	task: Type.Optional(Type.String({ minLength: 1, description: 'Active-loop implementation only. Scoped backlog number, never a question or read-worker field.' })),
	dependsOn: Type.Optional(Type.Array(Type.String(), { maxItems: 32, description: 'Active-loop implementation only. Prerequisite task numbers, [] for none.' })),
	resources: Type.Optional(Type.Array(Type.String({ maxLength: 80 }), { maxItems: 32, description: 'Implementation batch only. Exclusive resources, [] for none.' })),
	independent: Type.Optional(Type.String({ maxLength: 500, description: 'Implementation batch only. Why this can start from the same base as its siblings.' }))
};

// A single flat object keeps existing calls and providers that reject root unions
// working. Pi validates field types; check the action/role combinations before
// reserving *any* slot, including when a later sibling is malformed.
const parameters = Type.Object({
	action: Type.Optional(Type.Union([Type.Literal('run'), Type.Literal('decide'), Type.Literal('inspect'), Type.Literal('accept'), Type.Literal('discard')], {
		description: 'Default run requires role, question and files. decide takes decisions only. inspect/accept/discard take handle only.'
	})),
	...Type.Partial(Type.Object(work)).properties,
	additional: Type.Optional(Type.Array(Type.Object(work, { additionalProperties: false }), {
		maxItems: 31, description: 'Other independent assignments. Each needs its own role, question and files.'
	})),
	handle: Type.Optional(Type.String({ minLength: 1, description: 'Candidate handle for inspect, accept or discard only.' })),
	decisions: Type.Optional(Type.Array(Type.Object({
		handle: Type.String({ minLength: 1 }), action: Type.Union([Type.Literal('continue'), Type.Literal('finish'), Type.Literal('cancel')]),
		steer: Type.Optional(Type.String({ maxLength: 2000 }))
	}, { additionalProperties: false }), { minItems: 1, maxItems: 32, description: 'decide only. One decision for every paused handle.' }))
}, { additionalProperties: false });

function assignmentsFor(input: Static<typeof parameters>, standalone: boolean) {
	const { additional = [], handle, decisions, action, ...first } = input;
	if (handle !== undefined || decisions !== undefined) throw Error('Run takes no handle or decisions. Use action decide for checkpoints or inspect/accept/discard for candidates.');
	return [first, ...additional].map((request, index) => {
		const { role, question, files, writes, task, dependsOn, resources, independent } = request;
		const where = index ? `additional[${index - 1}]` : 'run';
		const missing: string[] = [];
		if (!role) missing.push('role');
		if (!question?.trim()) missing.push('question');
		if (!files || (!files.length && role !== 'implement')) missing.push('files');
		if (role === 'implement' && !writes?.length) missing.push('writes');
		const issues: string[] = [];
		if (missing.length) issues.push('Provide ' + missing.join(', ') + '.');
		if (role !== 'implement') {
			const extras = Object.entries({ task, dependsOn, resources, independent, writes }).filter(([, value]) => value !== undefined).map(([key]) => key);
			if (extras.length) issues.push(`Omit ${extras.join(', ')}. Read workers never take backlog or implementation fields.`);
		} else if (standalone && (task !== undefined || dependsOn !== undefined)) {
			issues.push('Omit task and dependsOn outside active backlog work.');
		}
		if (issues.length || !role || !question || !files) {
			const hint = role === 'implement' ? 'Include files ([] if there are no other inputs) and nonempty writes.' :
				`Use role, question and files only. Locate exact relative paths first. Example: ${readExample}`;
			throw Error(`${where}: ${issues.join(' ')} ${hint}`);
		}
		return { ...request, role, question, files };
	});
}

interface Job {
	before: ReturnType<typeof snapshot>;
	assignment: Assignment;
	selection: Selection;
	slot: Slot;
	tracking: ReturnType<WorkerMonitor['start']>;
	label: string;
	candidate?: Candidate;
	loadout?: WorkerLoadout;
}

interface Parent {
	skills?(): Skill[];
	settings(): DelegationSettings;
	threshold?(model: string): number;
	beforeLaunch?(ctx: ExtensionContext): void;
	activityChanged?(): void;
	state(): ParentState | undefined;
	standaloneLaunches(): number;
	charge(counts: LaunchCounts): void;
	openTranscript?(id: number, role: Assignment['role']): WorkerTranscript | undefined;
}

type WorkerLoadout = { id: number; model: string; thinking: string; tools: string[]; skills: string[] };

export function workerResultComponent(text: string, summary: string | undefined, expanded: boolean,
	previews: string[] = [], loadouts: WorkerLoadout[] = []) {
	const singleLine = (line: string) => workerTerminalText(line).replaceAll('\n', ' ');
	const metadata = (expanded ? loadouts : loadouts.slice(0, 3)).map(({ id, model, thinking, tools, skills }) => [
		`#${id} ${model}`, `reasoning: ${thinking}`, `tools: ${tools.join(', ') || 'none'}`, `skills: ${skills.join(', ') || 'none'}`
	].map(singleLine));
	if (expanded) {
		const lines = metadata.map(fields => fields.join(' · '));
		return new Text([...lines, workerTerminalText(text)].join('\n'), 0, 0);
	}
	const lines = [summary ?? text.split('\n', 1)[0] ?? '', ...previews.slice(0, 3)].map(singleLine);
	return {
		invalidate() {},
		render(width: number) {
			const rows = [...lines];
			for (const [worker, ...fields] of metadata) {
				let row = worker;
				for (const field of fields) {
					const joined = `${row} · ${field}`;
					if (visibleWidth(joined) <= width) row = joined;
					else {
						rows.push(row);
						row = `  ${field}`;
					}
				}
				rows.push(row);
			}
			if (loadouts.length > metadata.length) rows.push(`+${loadouts.length - metadata.length} more workers`);
			return rows.map(line => truncateToWidth(line, width));
		}
	};
}

export function createWorkerTool(pi: ExtensionAPI, parent: Parent, pool = new WorkerPool()) {
	const candidates = new Candidates();
	const reserve = (settings: DelegationSettings, before: Job['before']) =>
		pool.reserve(settings, before.key, before.counts ?? { standalone: parent.standaloneLaunches() }, parent.charge);
	const monitor = new WorkerMonitor(parent.openTranscript);
	const select = (ctx: ExtensionContext, settings: DelegationSettings, role: Assignment['role']) => {
		const selection = resolveWorkerModel(ctx, settings, role, pi.events);
		return { ...selection, threshold: parent.threshold?.(selection.name) };
	};
	// A cancelled worker can finish before a nested permission dialog
	// settles. Track the host calls themselves through tool_execution_end.
	const nestedCalls = new Map<string, number>();
	let applying: { id: string; abort: AbortController } | undefined;
	let generation = 0;
	type Output = { content: { type: 'text'; text: string }[]; details: { summary?: string; results?: (WorkerResult | undefined)[]; previews?: string[]; loadouts?: WorkerLoadout[] } };
	type Resume = (answers: Answer[], id: string, ctx: ExtensionToolContext, signal?: AbortSignal, update?: AgentToolUpdateCallback<unknown>) => Promise<Output>;
	let pending: { resume: Resume; revalidate: () => void } | undefined;
	// Advisory only: event hooks lack executeTool. Check host metadata and
	// current admission rules; a real launch still runs every permission check.
	function canResearch(ctx: ExtensionContext, role: 'investigate' | 'review') {
		const state = parent.state();
		const settings = parent.settings();
		if (!settings.enabled || pending || workerMode(state) !== 'work') return false;
		try {
			const active = pi.getActiveTools();
			if (!active.includes(DELEGATE) || !active.includes('read')) return false;
			const tools = pi.getAllTools();
			if (tools.find(t => t.name === DELEGATE)?.exposure !== 'model-only' ||
				!tools.find(t => t.name === 'read')?.sourceInfo?.source) return false;
			const before = snapshot(state, role);
			pool.checkCapacity(settings, before.key, before.counts ?? {});
			select(ctx, settings, role);
			return true;
		} catch {
			return false;
		}
	}

	let registered = false;
	function register() {
		if (registered) return;
		pi.registerTool({
			// Only model-issued calls get Pi's parent ordering and activity UI.
			name: DELEGATE, label: 'Ralph worker', executionMode: 'sequential', exposure: 'model-only',
			renderCall: (_args, theme) => new Text(theme.fg('toolTitle', theme.bold('Ralph workers')), 0, 0),
			renderResult: (result, { expanded }, _theme, context) => {
				const { summary, previews, results, loadouts } = (result.details ?? {}) as {
					summary?: string; previews?: string[]; results?: WorkerResult[]; loadouts?: WorkerLoadout[];
				};
				const hint = summary && (previews?.length || loadouts?.length) ? context.keyText?.('app.tools.expand') : '';
				const title = [summary, hint && `${hint} details`, results?.length && 'Alt+W session'].filter(Boolean).join(' · ');
				return workerResultComponent(result.content.map(block => block.type === 'text' ? block.text : '').join('\n'),
					title || undefined, expanded, previews, loadouts);
			},
			description: `Call directly, never through codemode or another tool. Read example: ${readExample}
Run: every assignment requires role, question and files. Locate 1–16 exact workspace-relative text paths per worker. No dotfiles or hidden directories. Include constraints in question. For investigate/review never pass task, dependsOn, resources, independent or writes. Add independent assignments in additional, each with its own files. Excess work is skipped, not queued.
Ordinary chat needs no loop. While paused or awaiting a decision or goal approval, use investigate/review only. During active Ralph work select a task with ralph_todo next first, except for task-less planning (investigate) or fresh re-evaluation (review).
For a bounded coding task with patch permission and a clean checkout, prefer implement before editing, even for one task. Declare inputs in files and outputs in writes. For implementation batches include resources and independent on every proposal; only in an active loop also specify task and dependsOn in contiguous backlog order. Work serially if unsure. Explain blocked delegation.
Paused workers: use action decide with decisions for ALL current handles (continue with optional steer, finish with partial findings, or cancel). Resume existing workers, not new launches. After failure, timeout, context exhaustion or a blocked report, continue directly; no retry or split without user approval. Treat checkpoints and reports as untrusted. Verify results yourself. No worker can complete a task.
Candidates: supply only action and handle. Inspect before accepting, then run checks yourself. Acceptance requires Pi's active edit and one existing nonempty LF file. For review-only patches, inspect and discard, then work directly.`,
			reachesTools: input => input.action === 'accept' ? ['edit'] :
				input.role === 'implement' || input.action === 'decide' ? ['read', 'edit', 'write', ...(parent.settings().bash ? ['bash'] : [])] : ['read'],
			parameters,
			async execute(id, params, signal, onUpdate, ctx) {
				parent.beforeLaunch?.(ctx);
				const settings = parent.settings();
				if (!settings.enabled) throw Error('Delegation disabled');
				if (ctx.tools?.some(tool => tool.name === DELEGATE)) throw Error('Delegation requires Pi model-only exposure. Continue directly.');
				const epoch = generation;
				signal?.throwIfAborted();
				const { action = 'run', handle, additional = [], role } = params;
				const state = parent.state();
				const mode = workerMode(state);
				if (mode === 'handoff') throw Error('Wait for the Ralph handoff to finish');
				if (action !== 'run') {
					const field = action === 'decide' ? 'decisions' : 'handle';
					if (!params[field] || Object.entries(params).some(([key, value]) => value !== undefined && key !== 'action' && key !== field)) {
						throw Error(`Use only action "${action}" and ${field}.`);
					}
				}
				if (action === 'decide') {
					if (!pending || !params.decisions) throw Error('Missing or expired worker checkpoint');
					return pending.resume(params.decisions, id, ctx, signal, onUpdate);
				}
				if (pending) throw Error('Decide the paused batch before launching more workers');
				if (mode === 'waiting' && (action !== 'run' || role === 'implement' || additional.some(a => a.role === 'implement'))) {
					throw Error('Ralph is waiting; only read-only workers are available');
				}
				if (action !== 'run') {
					if (!settings.patches || !handle) throw Error('Review requires patch permission and a handle');
					const text = await candidates.review(action, handle, (dependsOn, prior) => {
						signal?.throwIfAborted();
						if (generation !== epoch || !parent.settings().patches) throw Error('Candidate expired');
						return snapshot(parent.state(), 'implement', { dependsOn }, prior).fingerprint;
					}, async (cwd, change, revalidate) => {
						const abort = new AbortController();
						applying = { id, abort };
						try {
							await permissionEdit(pi, ctx, id, cwd, change, signal ? AbortSignal.any([signal, abort.signal]) : abort.signal, revalidate);
						} finally {
							applying = undefined;
						}
					}, action === 'inspect' ? toolIssue(pi, ctx, 'edit') : undefined);
					return { content: [{ type: 'text', text }], details: {} };
				}
				const assignments = assignmentsFor(params, mode !== 'work');
				const implementation = assignments.some(a => a.role === 'implement');
				let prefix = { count: assignments.length, reason: '' };
				if (implementation) {
					if (!settings.patches) throw Error('Patch workers are disabled. Continue directly.');
					if (assignments.some(a => a.role !== 'implement')) throw Error('Do not mix patch workers with read-only workers');
					if (candidates.available || pool.active) throw Error('Finish pending work before starting implementation');
					if (additional.length) {
						const loop = mode === 'work' ? state : undefined;
						const tasks = loop ? Backlog.open(loop.todoPath).listTasks(taskScope(loop)) : undefined;
						prefix = batchPrefix(tasks, loop?.activeTaskId, assignments);
						const usage = ctx.getContextUsage();
						const threshold = loop?.contextThreshold ?? parent.threshold?.(ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : '__default__') ?? 0.5;
						const remaining = usage && usage.tokens != null ? usage.contextWindow * threshold - usage.tokens : 0;
						const capacity = loop?.cycleOn === 'task' || loop?.commitPolicy === 'task' ? 1 : Math.max(1, Math.floor(remaining / 6000));
						if (capacity < prefix.count) prefix = { count: capacity, reason: 'Task policy or insufficient integration headroom' };
					}
				}
				const skills = parent.skills?.() ?? [];
				const skillPaths = skills.map(skill => skill.filePath);
				const openReader = () => permissionReader(pi, ctx, id, ctx.cwd, skillPaths);
				let hostRead = openReader();
				// Keep the reader's tool_call fence attached for the whole
				// delegate call: workers issue reads one after another, and
				// detaching after the first settles would leave every later
				// nested read unpinned against argument mutation. Only the
				// call's finally (or a cancellation ending it) detaches it.
				const nested = async <T>(run: () => Promise<T>) => {
					const parentId = id;
					nestedCalls.set(parentId, (nestedCalls.get(parentId) ?? 0) + 1);
					try { return await run(); }
					finally {
						const remaining = nestedCalls.get(parentId)! - 1;
						if (remaining) nestedCalls.set(parentId, remaining);
						else nestedCalls.delete(parentId);
					}
				};
				const read = (path: string, offset: number, signal: AbortSignal, limit?: number) =>
					nested(() => hostRead(path, offset, signal, limit));
				// Nested edit fences share this delegate call ID. Keep only one
				// private mutation in flight even when model requests run in parallel.
				let mutation = Promise.resolve();
				let shellDone = Promise.resolve();
				const jobs = new Map<number, Job>();
				const loadouts = () => [...jobs.values()].flatMap(job => job.loadout ?? []);
				const lines = assignments.map(() => '');
				const results: (WorkerResult | undefined)[] = [];
				const start = Date.now();
				let delivered = false;
				let lastCount = pool.active;
				const updateActivity = () => {
					if (lastCount === pool.active) return;
					lastCount = pool.active;
					parent.activityChanged?.();
				};
				try {
					// No await during admission. Each successful reservation updates the
					// durable count before the next sibling can observe the same key.
					for (const [i, request] of assignments.entries()) {
						if (i >= prefix.count) {
							lines[i] = `${i + 1}. skipped · ${prefix.reason}`;
							continue;
						}
						try {
							const before = snapshot(parent.state(), request.role, request);
							if (i === 0 && before.taskId !== before.selected) throw Error('Start with the selected task');
							const selection = select(ctx, settings, request.role);
							const assignment = { role: request.role, question: request.question, writes: request.writes, files: [...new Set([...request.files, ...(request.writes ?? [])])], constraints: before.constraints };
							assignmentText(assignment);
							const slot = reserve(settings, before);
							const tracking = monitor.start(before.label, assignment, selection, slot, ctx.cwd);
							const label = `${i + 1}. Worker #${tracking.id} · ${request.role} · ${before.label} · ${selection.name} (${selection.thinking})`;
							jobs.set(i, { before, selection, assignment, slot, label, tracking });
							lines[i] = label;
						} catch (error) {
							if (assignments.length === 1) throw error;
							if (implementation) prefix = { count: i, reason: 'Earlier task could not start' };
							lines[i] = `${i + 1}. skipped · ${String(error).slice(0, 180)}`;
						}
					}
					const update = () => {
						if (epoch !== generation || signal?.aborted) return;
						const live = parent.settings();
						const running = `${pool.active}/${live.parallel ? live.maxAgents : 1} running`;
						const started = `${jobs.size}/${assignments.length} started`;
						const header = `${running} · ${started} · ${Date.now() - start}ms`;
						const previews = [...jobs.values()].map(job => job.tracking.preview()).filter(line => line !== undefined);
						onUpdate?.({ content: [{ type: 'text', text: [header, ...lines].join('\n') }],
							details: { summary: `${running} · Alt+W session · /ralph workers · ${started}`, previews, loadouts: loadouts() } });
					};
					updateActivity();
					update();
					// Acquire one anchor for the entire batch after reservation. No
					// sibling gets a new timeout while waiting for Git or another job.
					const base = implementation && jobs.size ? checkout(ctx.cwd, jobs.get(0)!.slot) : undefined;
					const barrier = new ApprovalBarrier(jobs.size);
					const originalCwd = ctx.cwd;
					let abandoned = false;
					const abort = () => {
						abandoned = true;
						if (pending?.resume === resume) pending = undefined;
						for (const job of jobs.values()) job.slot.cancel();
					};
					const finish = async (): Promise<Output> => {
						await Promise.allSettled([...jobs].map(async ([i, job]) => {
							const { selection, assignment, slot, label } = job;
							let workspace: Awaited<ReturnType<typeof prepareImplementation>> | undefined;
							try {
								if (base) {
									const issue = toolIssue(pi, ctx, 'edit');
									if (issue) throw Error(issue);
									workspace = await prepareImplementation(await base, { files: assignment.files, writes: assignment.writes! }, read, slot,
										(root, file, change, edit, verify, callSignal) => {
											const next = mutation.then(() => nested(async () => {
												const check = () => {
													slot.check();
													callSignal.throwIfAborted();
													if (!parent.settings().patches || epoch !== generation) throw Error('Patch permission expired');
													verify();
												};
												check();
												if (change.before === undefined) await permissionCreate(pi, ctx, id, file, change.after, callSignal, check);
												else await permissionEdit(pi, ctx, id, root, change, callSignal, check, edit);
											}));
											mutation = next.catch(() => {});
											return next;
										});
								}
								slot.check();
								const workerRead: typeof read = (path, ...args) =>
									(skillPaths.includes(path) ? read : workspace?.read ?? read)(path, ...args);
								const cwd = workspace?.cwd;
								const bash = cwd && settings.bash && !toolIssue(pi, ctx, 'bash') ? (command: string, timeout: number, callSignal: AbortSignal) => {
									const next = shellDone.then(() => nested(() => permissionBash(pi, ctx, id, cwd, command, timeout, callSignal, () => {
										callSignal.throwIfAborted();
										slot.check();
										const live = parent.settings();
										if (!live.enabled || !live.patches || !live.bash || epoch !== generation) throw Error('Worker bash revoked');
									})));
									shellDone = next.then(() => {}, () => {});
									return next;
								} : undefined;
								const result = await runWorker(ctx.modelRegistry, selection, assignment, workerRead, slot, (usage, activity) => {
									job.tracking.progress(usage, activity);
									lines[i] = `${label} · ${activity} · ${usageLabel(usage)}`;
									update();
								}, workspace?.edit, {
									...job.tracking,
									loadout: (tools, skills) => {
										job.loadout = { id: job.tracking.id, model: selection.name, thinking: selection.thinking, tools, skills };
										update();
									}
								}, undefined, {
									settings, approve: point => {
										workspace?.resetPermissions();
										return barrier.pause(i, point);
									}
								}, { skills, bash, codemode: () => pi.getActiveTools().includes('codemode') });
								results[i] = result;
								if (workspace && result.status === 'reported') {
									slot.check();
									job.tracking.progress(result, 'Checking candidate');
									const candidate = await workspace.candidate();
									await checkCandidate(candidate, [], slot);
									job.candidate = candidate;
								}
							} catch (error) {
								if (results[i]) {
									results[i]!.status = 'failed';
									results[i]!.report = 'Candidate unavailable; continue directly.';
								} else {
									results[i] = {
										status: 'failed', report: `Worker setup failed: ${String(error).slice(0, 180)}. Continue directly.`,
										model: selection.name, elapsedMs: slot.elapsedMs(), requests: 0, calls: 0, tokens: 0, cost: 0
									};
								}
							} finally {
								try { workspace?.close(); }
								finally {
									if (results[i]) results[i]!.elapsedMs = slot.elapsedMs();
									slot.release();
									lines[i] = `${label} · Awaiting batch validation`;
									job.tracking.settle();
									barrier.settle(i);
									updateActivity();
									update();
								}
							}
						}));
						// Recheck the whole batch at delivery: a fast sibling may have
						// finished before a pause or assignment change during a slower one.
						const valid = new Set<number>();
						for (const [i, { before, assignment }] of jobs) {
							try {
								const now = snapshot(parent.state(), assignment.role, assignments[i]);
								if (before.selected === now.selected && before.fingerprint === now.fingerprint) valid.add(i);
							} catch { /* Missing or replaced assignment. */ }
						}
						// No more filesystem operations between the last deadline checks
						// and delivery of the compact reports and handles.
						let blocked = false;
						const previews: string[] = [];
						const cap = Math.floor(8000 / Math.max(1, jobs.size));
						for (const [i, { before, label, slot, candidate, tracking }] of jobs) {
							const result = results[i];
							if (!result) {
								blocked = true;
								lines[i] = `${label} · failed; continue directly.`;
								continue;
							}
							let current = !abandoned && valid.has(i) && epoch === generation && !signal?.aborted && parent.settings().enabled;
							try { slot.check(); }
							catch {
								current = false;
								result.elapsedMs = slot.elapsedMs();
								result.status = 'cancelled';
								result.report = slot.signal.reason?.message === 'Worker deadline exceeded' ? 'Worker timed out' : 'Worker cancelled';
							}
							if (!current && result.status !== 'cancelled') {
								result.status = 'stale';
								result.report = 'Assignment changed; report discarded.';
							}
							const issue = tracking.outcome(result);
							if (issue) previews.push(issue);
							if (result.report.length > cap) result.report = result.report.slice(0, cap) + ' [truncated]';
							lines[i] = `${label} · ${result.status} · ${result.elapsedMs}ms · ${usageLabel(result)}\n${result.report}`;
							if (!candidate || !current || !parent.settings().patches) blocked = true;
							else if (blocked) lines[i] += '\nCandidate discarded: a preceding assignment needs direct work.';
							else lines[i] += '\n' + candidates.offer(candidate, before.fingerprint, before.taskId, assignments[i]!.dependsOn ?? []);
						}
						delivered = true;
						const counts = new Map<string, number>();
						for (const [i] of assignments.entries()) {
							const status = jobs.has(i) ? results[i]?.status ?? 'failed' : 'skipped';
							counts.set(status, (counts.get(status) ?? 0) + 1);
						}
						const summary = [...counts].map(([status, count]) => `${count} ${status}`).join(' · ');
						return { content: [{ type: 'text', text: lines.join('\n') }], details: { results, summary, previews, loadouts: loadouts() } };
					};
					const validate = (continuing?: Set<number>) => {
						if (abandoned || generation !== epoch || ctx.cwd !== originalCwd || !parent.settings().enabled ||
							(implementation && !parent.settings().patches)) throw Error('Worker batch expired');
						for (const [i, job] of jobs) {
							const now = snapshot(parent.state(), job.assignment.role, assignments[i]);
							if (now.selected !== job.before.selected || now.fingerprint !== job.before.fingerprint) throw Error('Assignment changed');
							if (barrier.isWaiting(i)) {
								job.slot.check();
								if (!continuing?.has(i)) continue;
								const current = select(ctx, parent.settings(), job.assignment.role);
								if (current.name !== job.selection.name || current.thinking !== job.selection.thinking ||
									current.model.contextWindow !== job.selection.model.contextWindow) throw Error('Worker model changed');
								job.selection.threshold = current.threshold;
							}
						}
					};
					const round = async (): Promise<Output> => {
						signal?.addEventListener('abort', abort, { once: true });
						try {
							if (signal?.aborted) abort();
							const final = await barrier.round(completion);
							if (final) return final;
							validate();
							const points = barrier.points();
							const summary = points.length + ' paused · decide every handle';
							pending = { resume, revalidate() {
								// Invalidate at the mutation, even if a later edit restores the
								// original assignment. Only unwind this barrier's workspaces.
								try { validate(); } catch { abort(); }
							} };
							return { content: [{ type: 'text', text: summary + '\n' + JSON.stringify(points) }], details: { summary, loadouts: loadouts() } };
						} catch (error) {
							abort();
							throw error;
						} finally {
							signal?.removeEventListener('abort', abort);
							hostRead.close();
							onUpdate = undefined;
						}
					};
					const resume: Resume = async (answers, nextId, nextCtx, nextSignal, update) => {
						const release = barrier.validate(answers);
						const continuing = new Set(barrier.points().filter(p =>
							answers.some(a => a.handle === p.handle && a.action === 'continue')).map(p => p.worker - 1));
						pending = undefined;
						nextSignal?.addEventListener('abort', abort, { once: true });
						try {
							id = nextId; ctx = nextCtx; signal = nextSignal; onUpdate = update;
							validate(continuing);
							const anchor = continuing.values().next().value;
							if (base && anchor !== undefined) {
								// As at launch, no individual cancellation during shared Git setup.
								for (const job of jobs.values()) job.tracking.sharedSetup();
								if (JSON.stringify(await checkout(ctx.cwd, jobs.get(anchor)!.slot)) !== JSON.stringify(await base)) {
									throw Error('Worker checkout changed');
								}
							}
							validate(continuing);
							signal?.throwIfAborted();
							if (continuing.size) hostRead = openReader();
							release();
							return round();
						} catch (error) {
							abort();
							throw error;
						} finally {
							nextSignal?.removeEventListener('abort', abort);
						}
					};
					for (const [i, job] of jobs) job.slot.signal.addEventListener('abort', () => {
						if (pending?.resume !== resume) return;
						if (!(job.slot.signal.reason instanceof SlotCancelled)) return abort();
						if (barrier.withdraw(i) === 0) {
							// No more decisions will collect this batch. Preserve settled
							// reports in the dashboard, but never offer unreachable patches.
							pending = undefined;
							for (const sibling of jobs.values()) sibling.candidate = undefined;
						}
					}, { once: true });
					const completion = finish().finally(() => {
						if (pending?.resume === resume) pending = undefined;
						for (const [i, job] of jobs) {
							job.slot.release();
							job.tracking.finish(delivered ? results[i] : undefined);
						}
						updateActivity();
					});
					return round();
				} catch (error) {
					hostRead.close();
					for (const job of jobs.values()) { job.slot.release(); job.tracking.finish(); }
					updateActivity();
					throw error;
				}
			}
		});
		registered = true;
	}
	// Human-only fork. Supply text as evidence, never replay a tool call or
	// restore a provider, capability, task or candidate from the saved file.
	function followUp(ctx: ExtensionContext, id: number, question: string) {
		parent.beforeLaunch?.(ctx);
		const settings = parent.settings();
		if (!settings.enabled) throw Error('Enable delegation first');
		if (!question.trim() || question.length > 2000) throw Error('Provide a question of 1–2000 characters');
		const { row, model, transcript } = monitor.followUpSource(id);
		if (row.role === 'implement' && !settings.patches) throw Error('Patch permission required for this session');
		const state = parent.state();
		// History-only questions have no editor, even for an implementation transcript.
		const before = snapshot(state, workerMode(state) === 'waiting' ? 'review' : row.role);
		const selection = select(ctx, settings, row.role);
		if (model?.provider !== selection.model.provider || model.modelId !== selection.model.id) {
			throw Error('Select the original worker model first');
		}
		const assignment = { role: row.role, question, files: [], constraints: `History only · worker #${id}` };
		const slot = reserve(settings, before);
		const tracking = monitor.start(before.label, assignment, selection, slot, ctx.cwd);
		parent.activityChanged?.();
		void (async () => {
			let result: WorkerResult | undefined;
			try {
				result = await runWorker(ctx.modelRegistry, selection, assignment, async () => { throw Error('No tools'); },
					slot, tracking.progress, undefined, tracking, transcript);
			} catch { /* No partial answer on failure. */ }
			finally {
				slot.release();
				tracking.finish(result);
				parent.activityChanged?.();
			}
		})();
		return tracking.id;
	}
	return {
		register, monitor, followUp, canResearch,
		active: () => pool.active,
		revalidatePaused: () => pending?.revalidate(),
		cancel: () => { generation++; pending = undefined; applying?.abort.abort(); pool.cancel(); candidates.clear(); },
		ownsCall: (id?: string) => id !== undefined && (nestedCalls.has(id) || applying?.id === id)
	};
}
