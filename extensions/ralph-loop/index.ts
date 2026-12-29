import {
	CONFIG_DIR_NAME,
	getAgentDir,
	getMarkdownTheme,
	type Skill,
	type ExtensionAPI,
	type ExtensionCommandContext,
	type ExtensionContext
} from '@earendil-works/pi-coding-agent';
import {
	Input,
	Markdown,
	type AutocompleteItem,
	type SettingItem,
	Text,
	truncateToWidth,
	visibleWidth
} from '@earendil-works/pi-tui';
import { execFileSync } from 'node:child_process';
import { stripVTControlCharacters } from 'node:util';
import { copyFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { Type } from 'typebox';
import {
	Backlog,
	formatBacklog,
	formatGoal,
	formatNextTask,
	formatSearchResults,
	formatTaskDetail,
	isRalphBacklog,
	NotRalphBacklogError,
	truncateCheckpoint,
	type CompletionEntry,
	type Goal,
	type GoalStatus
} from './backlog.ts';
import { createTodosView, type TodosView } from './todos-view.ts';
import { cycleAction } from './cycle-policy.ts';
import { COMMIT_POLICIES, isCommitPolicy, type CommitPolicy } from './commit-policy.ts';
import { evidenceKey, findingKey, scoreHandoff, sourceKey, type Progress } from './progress.ts';
import { loadChecks, parseChecks, repoRoot, reviewIssues, reviewSummary, saveChecks, verifyGoal } from './verification.ts';
import { renderPrompt } from './prompt-template.ts';
import { createDraftPreview, createGoalReview, type ReviewChoice } from './goal-review.ts';
import { contextMeter, createRalphHome, type RalphDashboard, type RalphHome } from './ralph-home.ts';
import { CONFIG_PANEL_HEIGHT, CONFIG_PANEL_WIDTH, createRalphSettings, contextModels, effectiveLabel } from './ralph-settings.ts';
import { WorkerArchive } from './worker-archive.ts';
import { workerView } from './worker-view.ts';
import { WorkerPane } from './worker-zellij.ts';
import { WorkerTranscriptPanes } from './worker-transcripts.ts';
import { createWorkerTool } from './worker-tool.ts';
import { CYCLE_TOOL_NAME, DELEGATE, RALPH_TOOL_NAMES } from './ralph-tools.ts';
import { workerMode } from './worker-assignment.ts';
import type { LaunchCounts } from './delegation.ts';
import { applyWorkerValue, changeWorkerSetting, isWorkerModelSetting, isWorkerSetting, workerItems, workerSettings, workerValues, type WorkerModels } from './delegation-settings.ts';
import { changeOverride, configScopes, layer, overrideValue, resolveSetting, scopeNames, storedOverrides, UNSET, type ConfigScope, type SettingOverrides } from './config-scopes.ts';
import type { RalphViewTheme } from './view-kit.ts';
import { RALPH_COMMANDS, RALPH_COMMAND_SUMMARY } from './ralph-commands.ts';

const Finding = Type.Optional(Type.Object({
	experiment: Type.String({ minLength: 1 }),
	result: Type.String({ minLength: 1 })
}, { description: 'Optional checkpoint evidence: a reproducible experiment and observed result, including a failed approach.' }));

const STATE_TYPE = 'ralph-loop-state';
const STANDALONE_LAUNCHES_TYPE = 'ralph-standalone-launches';
const CONFIG_TYPE = 'ralph-loop-config';
const DRAFT_TYPE = 'ralph-goal-draft';
const DND_OVERRIDE_TYPE = 'ralph-dnd-override';
const AUTO_OVERRIDE_TYPE = 'ralph-auto-override';
const CONFIG_FILE_NAME = 'ralph-loop.json';
/** The global config store file (in the ralph directory of pi's global agent directory): settings per directory and, for git repositories, per branch. */
const GLOBAL_CONFIG_FILE_NAME = 'config.json';
/** The branch key for non-git directories and detached HEAD, and the per-directory fallback when a branch has no entry of its own. */
const DEFAULT_BRANCH_KEY = 'default';
/** Marks the beginning of an independent Ralph iteration in the same session. */
const CONTEXT_BOUNDARY_TYPE = 'ralph-loop-context-boundary';
const INSTRUCTION_TYPE = 'ralph-loop-instruction';
const RECORDING_TYPE = 'ralph-loop-recording';
const REMINDER_TYPE = 'ralph-loop-reminder';
/** Completion-summary message injected at the start of each fresh Ralph iteration. */
const COMPLETION_SUMMARY_TYPE = 'ralph-loop-completion-summary';
/** Marker in a ralph-provided compaction entry's details (distinguishes it from pi's LLM compactions). */
const COMPACTION_SOURCE = 'ralph-loop';
/**
 * pi-loop-police detection events that indicate a reasoning loop (repeated
 * thinking, within one stream or across turns). Only these trigger the
 * cycle instruction (active loop) or the auto-loop arming (auto mode, no
 * active loop). Tool-call detections (tool_loop, file_scan_loop,
 * redundant_reread, search_spiral) and output-stream loops are ignored on
 * purpose: cycling on repeated tool calls is too restrictive for legitimate
 * re-runs (build/test/lint).
 */
const LOOP_POLICE_REASONING_EVENTS = new Set(['stagnation', 'rederived_reasoning', 'thinking_loop', 'semantic_loop']);
/**
 * loop-police events that abort the run itself (stream truncation): the
 * detection lands mid-stream, loop-police calls ctx.abort(), and the run
 * settles as 'aborted' — indistinguishable from a user Escape unless ralph
 * marks it. (stagnation / rederived_reasoning fire on clean turns and only
 * trigger a recovery turn; tool detections block calls without aborting.)
 */
const LOOP_POLICE_STREAM_EVENTS = new Set(['thinking_loop', 'semantic_loop', 'output_loop', 'output_semantic_loop']);
/**
 * The ralph backlog directory: every loop (tasks/goal/auto) and every idle
 * ralph_todo/ralph_goal read runs on the per-session ralph file here. Stored
 * in the ralph subdirectory of pi's global agent directory (like sessions in
 * its sessions subdirectory), one per session (`<session-id>.db`), so it
 * stays out of the project — no check-in, nothing lost in the repository —
 * and can be looked back on globally. A per-session file also leaves room
 * for multiple categories in one file. The file is a SQLite database (the
 * extension marks the format: .db is SQLite, the legacy .ralph name is the
 * human-readable text format, auto-migrated on open).
 */
const AUTO_TODO_DIR = 'ralph';
const autoTodoPath = (ctx: ExtensionContext): string =>
	join(getAgentDir(), AUTO_TODO_DIR, `${ctx.sessionManager.getSessionId()}.db`);
const DEFAULT_CONTEXT_THRESHOLD = 0.5;
const DEFAULT_DND_MODE = false;
const DEFAULT_MAX_ITERATIONS = 10;
const DEFAULT_CHECKPOINT_CAP_CHARS = 600;
/**
 * Finish-up watchdog: the work tool calls a model may still make after the
 * finish-up recording prompt is delivered before Ralph reminds it to stop
 * working; one further work tool call after the reminder aborts the run so
 * the settle delivers the recording prompt as a fresh run.
 */
const DEFAULT_FINISH_UP_WORK_TOOL_LIMIT = 6;
const DEFAULT_COMPACTION_MODE = true;
const DEFAULT_MODEL_CONFIG_KEY = '__default__';
/**
 * The auto mode setting: off — nothing automatic; on — the auto loop arms
 * itself when the context crosses the budget (at session start or mid-session)
 * and records todos for the next iteration. The loop itself only starts via
 * /ralph start.
 */
type AutoMode = 'off' | 'on';
const DEFAULT_AUTO_MODE: AutoMode = 'off';
/**
 * The cycle policy: task — a fresh iteration after every completed task
 * (planned, feature-sized backlogs); budget — work task after task, fresh
 * iteration only at the context budget (fine-grained rolling handoff todos).
 */
type CycleOnPolicy = 'task' | 'budget';
/** The cycle policy per loop mode. */
interface CycleOn {
	tasks: CycleOnPolicy;
	goal: CycleOnPolicy;
	auto: CycleOnPolicy;
}
const LEGACY_CYCLE_ON: CycleOn = { tasks: 'task', goal: 'task', auto: 'budget' };
const DEFAULT_CYCLE_ON: CycleOn = { tasks: 'budget', goal: 'budget', auto: 'budget' };
/** The cycle policy for a loop mode. */
function cycleOnFor(mode: 'tasks' | 'goal' | 'auto', config: RalphConfig): CycleOnPolicy {
	return config.cycleOn?.[mode] ?? DEFAULT_CYCLE_ON[mode];
}
/**
 * Session rollover (opt-in). When a cycle boundary is reached and the session
 * is heavy (the session-file / message-count limits), or a manual
 * `/ralph rollover` is scheduled, the loop
 * moves to a NEW pi session instead of a same-session context cut: the
 * backlog file is copied over (the old file recorded as a source), the loop
 * state (iteration count against maxIterations, category, pending decision)
 * is carried with a continuedFrom lineage, and the fresh iteration starts in
 * the new session. The old session stays as a read-only archive.
 */
interface RolloverConfig {
	/** Master switch for the AUTOMATIC (heaviness) trigger: when false, only a manual /ralph rollover rolls the session over — the manual command always works. */
	enabled: boolean;
	/** Roll over when the session file is at least this large (MB). */
	maxMB: number;
	/** Roll over when the active branch has at least this many messages. */
	maxMessages: number;
}
const DEFAULT_ROLLOVER: RolloverConfig = { enabled: false, maxMB: 50, maxMessages: 3000 };

function isRolloverConfig(value: unknown): value is RolloverConfig {
	if (!value || typeof value !== 'object') return false;
	const v = value as Partial<RolloverConfig>;
	return (
		typeof v.enabled === 'boolean' &&
		typeof v.maxMB === 'number' &&
		v.maxMB >= 1 &&
		typeof v.maxMessages === 'number' &&
		v.maxMessages >= 10
	);
}

/** Fill in rollover fields missing from configs saved before the setting existed. */
function migrateRollover(value: unknown): RolloverConfig {
	if (isRolloverConfig(value)) return value;
	const v = (value ?? {}) as Partial<RolloverConfig>;
	return {
		enabled: typeof v.enabled === 'boolean' ? v.enabled : DEFAULT_ROLLOVER.enabled,
		maxMB: typeof v.maxMB === 'number' && v.maxMB >= 1 ? v.maxMB : DEFAULT_ROLLOVER.maxMB,
		maxMessages: typeof v.maxMessages === 'number' && v.maxMessages >= 10 ? v.maxMessages : DEFAULT_ROLLOVER.maxMessages
	};
}

interface SessionHealth {
	sizeMB: number;
	messages: number;
}
/**
 * Measure how heavy a session's transcript is — the signals the UI render
 * cost tracks: the session file size (the transcript only ever grows) and the
 * branch message count.
 */
function measureSessionHealth(ctx: ExtensionContext): SessionHealth {
	let messages = 0;
	try {
		for (const entry of ctx.sessionManager.getBranch()) if (entry.type === 'message') messages += 1;
	} catch {
		// Unreadable session (in-memory test context): rely on the file signals.
	}
	let sizeMB = 0;
	try {
		const file = ctx.sessionManager.getSessionFile();
		if (file) sizeMB = statSync(file).size / 1048576;
	} catch {
		// In-memory session: no file to measure.
	}
	return { sizeMB, messages };
}
/** Compare a session's health against the rollover limits. Returns a reason string when any limit is met or exceeded. */
function probeSessionHealth(health: SessionHealth, rollover: RolloverConfig): { reason?: string } {
	const reasons: string[] = [];
	if (health.sizeMB >= rollover.maxMB) reasons.push(`session file ${health.sizeMB.toFixed(0)}MB (limit ${rollover.maxMB}MB)`);
	if (health.messages >= rollover.maxMessages) reasons.push(`${health.messages} messages (limit ${rollover.maxMessages})`);
	return { reason: reasons.length > 0 ? reasons.join('; ') : undefined };
}

/** On-demand action reference; the compact tool descriptions point here instead of always-in-context text. */
const REFERENCE_DOC = join(import.meta.dirname, 'docs', 'ralph-backlog.md');

type CycleReason = 'completed-task' | 'plan-updated' | 'phase-changed' | 'context-limit' | 'model-requested' | 'iteration-ended' | 'loop-escape';

interface RalphConfig {
	/**
	 * Fresh-context thresholds keyed by provider/model. The default keeps
	 * existing projects working until a model receives an explicit setting.
	 */
	contextThresholds: Record<string, number>;
	dndMode: boolean;
	maxIterations: number;
	maxStalledIterations: number;
	/**
	 * Character guideline for checkpoint notes: over the cap, the checkpoint
	 * tool result asks the model to re-record a condensed one, and the
	 * injected checkpoints (goal block, progress summary) are truncated.
	 * 0 disables the feedback and the injection cap.
	 */
	checkpointCapChars: number;
	/**
	 * Hide each finished iteration from the TUI at every cycle via an
	 * extension-provided compaction (no LLM call).
	 */
	compactionMode: boolean;
	/**
	 * Finish-up watchdog: the non-ralph (work) tool calls a model may still
	 * make after the finish-up recording prompt is delivered before Ralph
	 * reminds it to stop working; one further work tool call after the
	 * reminder aborts the run and the settle delivers the recording prompt as
	 * a fresh run. 0 reminds on the first work tool call.
	 */
	finishUpWorkToolLimit: number;
	/**
	 * The auto loop (state in the per-session <session-id>.db in the global
	 * agent directory, auto-created session category, ralph_todo tool, cycle
	 * per the cycle policy — default: the context budget): off — nothing
	 * automatic; on — the loop starts at session start; auto — the loop arms
	 * itself when the context crosses the budget (at session start or
	 * mid-session) and records todos for the next iteration. A plain
	 * /ralph start uses the auto loop unless the mode is off (an explicit
	 * --goal start is unaffected).
	 */
	autoMode: AutoMode;
	/** When a fresh iteration starts, per loop mode: task — after every completed task; budget — only at the context budget. */
	cycleOn: CycleOn;
	commitPolicy: CommitPolicy;
	/** Session rollover at cycle boundaries (opt-in; see RolloverConfig). */
	rollover: RolloverConfig;
}

interface LegacyRalphConfig {
	contextThreshold: number;
	dndMode?: boolean;
	autoApproveDecisions?: boolean;
	maxIterations?: number;
}

function isCycleOnPolicy(value: unknown): value is CycleOnPolicy {
	return value === 'task' || value === 'budget';
}

function isCycleOn(value: unknown): value is CycleOn {
	if (!value || typeof value !== 'object') return false;
	const v = value as Partial<CycleOn>;
	return isCycleOnPolicy(v.tasks) && isCycleOnPolicy(v.goal) && isCycleOnPolicy(v.auto);
}

/** The legacy single cycle policy (pre per-mode config). */
function isLegacyCycleOn(value: unknown): value is 'default' | 'task' | 'budget' {
	return value === 'default' || value === 'task' || value === 'budget';
}

/** Migrate a stored cycle policy to the per-mode form (legacy: "task"/"budget" → all modes, "default"/missing → built-in). */
function migrateCycleOn(value: unknown): CycleOn {
	if (isCycleOn(value)) return value;
	if (value === 'task' || value === 'budget') return { tasks: value, goal: value, auto: value };
	return { ...LEGACY_CYCLE_ON };
}

/** Lineage written at a session rollover: the session the loop was handed off from. */
interface ContinuedFrom {
	sessionId: string;
	sessionPath: string;
	/** The iteration number the loop carried into this session. */
	iteration: number;
}

function isContinuedFrom(value: unknown): value is ContinuedFrom {
	if (!value || typeof value !== 'object') return false;
	const v = value as Partial<ContinuedFrom>;
	return typeof v.sessionId === 'string' && typeof v.sessionPath === 'string' && typeof v.iteration === 'number' && v.iteration >= 1;
}

/** The model selection a rollover captured from the old session, applied to the new runtime at the continued session's session_start. */
interface CarriedSelection {
	provider: string;
	modelId: string;
	thinkingLevel?: string;
}

function isCarriedSelection(value: unknown): value is CarriedSelection {
	if (!value || typeof value !== 'object') return false;
	const v = value as Partial<CarriedSelection>;
	return (
		typeof v.provider === 'string' &&
		typeof v.modelId === 'string' &&
		(v.thinkingLevel === undefined || typeof v.thinkingLevel === 'string')
	);
}

interface RalphState {
	/** The active model's threshold, retained for this Ralph session. */
	contextThreshold: number;
	dndMode: boolean;
	enabled: boolean;
	/** Loop policy: the finite task backlog, the single goal, or the auto loop. */
	mode: 'tasks' | 'goal' | 'auto';
	/** The live cycle policy for this loop, updated when its mode's config setting changes. */
	cycleOn: 'task' | 'budget';
	commitPolicy: CommitPolicy;
	/** Keep the settings fallback separate from a goal review's loop-only choice. */
	configuredCommitPolicy?: CommitPolicy;
	todoPath: string;
	/** Compact backlog diff inputs at the start of the current loop (never cycled). */
	loopStart: LoopStartSnapshot;
	/** Compact backlog diff inputs at the start of the current iteration. */
	baseline: BaselineSnapshot;
	/** Epoch ms when the baseline was taken; attributes completions to the current iteration. */
	baselineTime: number;
	/** 1-based count of Ralph iterations started in this session. */
	iteration: number;
	/** 1-based count of iterations spent on the current TODO task. */
	taskIteration: number;
	/** The TODO task number (from countTodoTasks) that taskIteration refers to. */
	taskNumber?: number;
	maxIterations: number;
	maxStalledIterations?: number;
	progress?: Progress;
	pendingFindings?: string[];
	stallPaused?: boolean;
	/** Character guideline for checkpoint notes (from the loop's config; 0 disables feedback and injection caps). */
	checkpointCapChars: number;
	cycleQueued: boolean;
	/** Why a fresh iteration is pending. Retained while a context checkpoint runs. */
	cycleReason?: CycleReason;
	/** The model is recording a durable checkpoint before the fresh iteration starts. */
	cycleCheckpointing: boolean;
	/** A stop was requested while the current iteration is still running. */
	stopRequested: boolean;
	/** Ordinary pauses resume on input. Draft refinement must stay in chat. */
	paused: boolean;
	draftPaused?: boolean;
	/** A decision requested through this session is awaiting the user's answer. */
	blocked: boolean;
	/** The precise decision question shown to the user and retained across reloads. */
	blockedItem?: string;
	/** Only tasks in this category count as open/complete (ralph-format backlogs). */
	category?: string;
	/** Task numbers that flipped to done for the pending completed-task cycle. */
	completedTasks?: string[];
	/** Why the model requested the pending model-requested cycle; carried into the recording prompt and the fresh iteration's prompt. */
	cycleNote?: string;
	/** Queue an extension reload at the pending cycle boundary: after the recording turn and the context cut, before the fresh iteration's first request. */
	reloadRequested?: boolean;
	/** Absent for legacy loops that rewrite task bodies. */
	checkpointHandoff?: boolean;
	workerLaunches?: LaunchCounts;
	/** One automatic read launch per selected task or goal phase per context. */
	autoReadKeys?: string[];
	activeTaskId?: number;
	activeTaskTitle?: string;
	worktreeNote?: string;
	handoffRetried?: boolean;
	/** A receipt for this iteration, not an iteration number inherited from an earlier run. */
	checkpointKey?: string;
	nudgedIds?: number[];
	continuationPending?: boolean;
	/** The next cycle boundary rolls the loop over to a new pi session instead of a same-session context cut (set by /ralph rollover; cleared by the rollover or --cancel). */
	rolloverRequested?: boolean;
	/** Lineage: the session this loop was rolled over from (set by the rollover). */
	continuedFrom?: ContinuedFrom;
	/** The old session's model selection, captured by the rollover and applied to the new runtime at the continued session's session_start ("new" only — never re-derived from the branch, which other extensions' session_start handlers can clobber). */
	carriedSelection?: CarriedSelection;
}

/**
 * Compact diff inputs captured from a backlog at the start of an iteration.
 * The full rendered backlog can run to hundreds of KB and grows over the
 * loop's lifetime, and the session file is append-only and re-read on every
 * resume — so the state persists only what the diff checks need (task-id
 * sets, a count, the goal phase), never the backlog text. The "after" side
 * of every diff is always the backlog re-read from disk.
 */
interface BaselineSnapshot {
	/** Whether the snapshot is a ralph-format backlog (vs Markdown). */
	ralph: boolean;
	/** Completed task count in scope at the snapshot (completed-task cycle trigger). */
	completed: number;
	/** Open task ids in scope at the snapshot (ralph format; plan-growth check). */
	openIds?: number[];
	/** Done task ids at the snapshot, all categories (ralph format; completion attribution). */
	doneIds?: number[];
	/** Goal phase in scope at the snapshot (goal mode). */
	phase?: GoalPhase;
}

/** The loop-level snapshot: the baseline plus what the per-loop completion summary diffs against. */
interface LoopStartSnapshot extends BaselineSnapshot {
	/** Highest completion-log entry id at loop start; entries above it are new (ids are never reused). */
	maxLogEntryId?: number;
	/** Non-null task checkpoints in scope at loop start, by task id. */
	taskCheckpoints?: Record<number, string>;
	/** Goal checkpoint text at loop start. */
	goalCheckpoint?: string | null;
}

function isBaselineSnapshot(value: unknown): value is BaselineSnapshot {
	if (!value || typeof value !== 'object') return false;
	const s = value as Partial<BaselineSnapshot>;
	return (
		typeof s.ralph === 'boolean' &&
		typeof s.completed === 'number' &&
		(s.openIds === undefined || (Array.isArray(s.openIds) && s.openIds.every((v) => typeof v === 'number'))) &&
		(s.doneIds === undefined || (Array.isArray(s.doneIds) && s.doneIds.every((v) => typeof v === 'number'))) &&
		(s.phase === undefined || s.phase === 'planning' || s.phase === 'execution' || s.phase === 're-evaluation')
	);
}

function isLoopStartSnapshot(value: unknown): value is LoopStartSnapshot {
	if (!isBaselineSnapshot(value)) return false;
	const s = value as Partial<LoopStartSnapshot>;
	return (
		(s.maxLogEntryId === undefined || typeof s.maxLogEntryId === 'number') &&
		(s.taskCheckpoints === undefined ||
			(typeof s.taskCheckpoints === 'object' &&
				s.taskCheckpoints !== null &&
				!Array.isArray(s.taskCheckpoints) &&
				Object.values(s.taskCheckpoints).every((v) => typeof v === 'string'))) &&
		(s.goalCheckpoint === undefined || s.goalCheckpoint === null || typeof s.goalCheckpoint === 'string')
	);
}

/** State fields persisted under older names (pre cycle rename, pre compact snapshots). */
type LegacyRalphStateFields = {
	autoApproveDecisions?: boolean;
	rotateOn?: 'task' | 'budget';
	rotationQueued?: boolean;
	rotationReason?: CycleReason;
	rotationCheckpointing?: boolean;
	rotationNote?: string;
	/** Full rendered backlog text (pre compact snapshots). */
	loopStartTodo?: string;
	baselineTodo?: string;
};

function isRalphState(value: unknown): value is RalphState {
	if (!value || typeof value !== 'object') return false;
	const state = value as Partial<RalphState> & LegacyRalphStateFields;
	const cycleOn = state.cycleOn ?? state.rotateOn;
	const cycleQueued = state.cycleQueued ?? state.rotationQueued;
	const cycleReason = state.cycleReason ?? state.rotationReason;
	const cycleCheckpointing = state.cycleCheckpointing ?? state.rotationCheckpointing;
	const cycleNote = state.cycleNote ?? state.rotationNote;
	return (
		typeof state.enabled === 'boolean' &&
		(state.mode === undefined || state.mode === 'tasks' || state.mode === 'goal' || state.mode === 'auto') &&
		(cycleOn === undefined || cycleOn === 'task' || cycleOn === 'budget') &&
		(state.commitPolicy === undefined || isCommitPolicy(state.commitPolicy)) &&
		(state.configuredCommitPolicy === undefined || isCommitPolicy(state.configuredCommitPolicy)) &&
		typeof state.todoPath === 'string' &&
		(isBaselineSnapshot(state.baseline) || typeof state.baselineTodo === 'string') &&
		(state.loopStart === undefined ||
			isLoopStartSnapshot(state.loopStart) ||
			typeof state.loopStartTodo === 'string') &&
		(state.baselineTime === undefined || typeof state.baselineTime === 'number') &&
		(state.iteration === undefined || (typeof state.iteration === 'number' && state.iteration >= 1)) &&
		(state.taskIteration === undefined || (typeof state.taskIteration === 'number' && state.taskIteration >= 1)) &&
		(state.taskNumber === undefined || (typeof state.taskNumber === 'number' && state.taskNumber >= 1)) &&
		(state.maxIterations === undefined || (typeof state.maxIterations === 'number' && state.maxIterations >= 1)) &&
		(state.maxStalledIterations === undefined || isCheckpointCapChars(state.maxStalledIterations)) &&
		(state.progress === undefined || (!!state.progress && isCheckpointCapChars(state.progress.streak) &&
			isCheckpointCapChars(state.progress.scored) && typeof state.progress.reason === 'string' &&
			Array.isArray(state.progress.seen) && state.progress.seen.every(key => typeof key === 'string'))) &&
		(state.pendingFindings === undefined || (Array.isArray(state.pendingFindings) && state.pendingFindings.every(key => typeof key === 'string'))) &&
		(state.autoReadKeys === undefined || (Array.isArray(state.autoReadKeys) && state.autoReadKeys.every(key => typeof key === 'string'))) &&
		(state.nudgedIds === undefined || (Array.isArray(state.nudgedIds) && state.nudgedIds.every(Number.isInteger))) &&
		(state.checkpointCapChars === undefined || isCheckpointCapChars(state.checkpointCapChars)) &&
		typeof state.contextThreshold === 'number' &&
		(state.dndMode === undefined || typeof state.dndMode === 'boolean') &&
		typeof cycleQueued === 'boolean' &&
		(cycleReason === undefined ||
			cycleReason === 'completed-task' ||
			cycleReason === 'plan-updated' ||
			cycleReason === 'phase-changed' ||
			cycleReason === 'context-limit' ||
			cycleReason === 'model-requested' ||
			cycleReason === 'iteration-ended' ||
			cycleReason === 'loop-escape') &&
		(cycleNote === undefined || typeof cycleNote === 'string') &&
		(state.reloadRequested === undefined || typeof state.reloadRequested === 'boolean') &&
		(state.checkpointHandoff === undefined || typeof state.checkpointHandoff === 'boolean') &&
		(cycleCheckpointing === undefined || typeof cycleCheckpointing === 'boolean') &&
		(state.stopRequested === undefined || typeof state.stopRequested === 'boolean') &&
		(state.paused === undefined || typeof state.paused === 'boolean') &&
		(state.draftPaused === undefined || typeof state.draftPaused === 'boolean') &&
		(state.blocked === undefined || typeof state.blocked === 'boolean') &&
		(state.blockedItem === undefined || typeof state.blockedItem === 'string') &&
		(state.rolloverRequested === undefined || typeof state.rolloverRequested === 'boolean') &&
		(state.continuedFrom === undefined || isContinuedFrom(state.continuedFrom)) &&
		(state.carriedSelection === undefined || isCarriedSelection(state.carriedSelection)) &&
		(state.category === undefined || typeof state.category === 'string') &&
			(state.completedTasks === undefined ||
				(Array.isArray(state.completedTasks) && state.completedTasks.every((value) => typeof value === 'string')))
	);
}

/** Keep sessions created before graceful stopping/blocking/configuration/compact snapshots was added compatible. */
function normalizeState(state: RalphState): RalphState {
	const mode = state.mode ?? 'tasks';
	// Strip renamed settings, old rotation fields, and full-text backlog
	// snapshots so they are not re-persisted.
	const {
		autoApproveDecisions: legacyAutoApprove,
		rotateOn: legacyCycleOn,
		rotationQueued: legacyCycleQueued,
		rotationReason: legacyCycleReason,
		rotationCheckpointing: legacyCycleCheckpointing,
		rotationNote: legacyCycleNote,
		loopStartTodo: legacyLoopStartTodo,
		baselineTodo: legacyBaselineTodo,
		...rest
	} = state as RalphState & LegacyRalphStateFields;
	// Legacy entries carry the full rendered backlog text; rebuild the compact
	// snapshots from it. The diff scope is the state's (the auto loop works
	// through every list). Restore normalizes only the last entry, so this
	// runs once per session start.
	const scope = mode === 'auto' ? undefined : state.category;
	const baseline = isBaselineSnapshot(state.baseline)
		? state.baseline
		: snapshotBaseline(legacyBaselineTodo ?? '', scope);
	const loopStart = isLoopStartSnapshot(state.loopStart)
		? state.loopStart
		: typeof legacyLoopStartTodo === 'string'
			? snapshotLoopStart(legacyLoopStartTodo, scope)
			: baseline;
	return {
		...rest,
		mode,
		cycleOn: state.cycleOn ?? legacyCycleOn ?? (mode === 'auto' ? 'budget' : 'task'),
		commitPolicy: state.commitPolicy ?? 'task',
		dndMode: state.dndMode ?? (typeof legacyAutoApprove === 'boolean' ? legacyAutoApprove : DEFAULT_DND_MODE),
		iteration: state.iteration ?? 1,
		taskIteration: state.taskIteration ?? 1,
		maxIterations: state.maxIterations ?? DEFAULT_MAX_ITERATIONS,
		checkpointCapChars: state.checkpointCapChars ?? DEFAULT_CHECKPOINT_CAP_CHARS,
		baseline,
		loopStart,
		baselineTime: state.baselineTime ?? Date.now(),
		cycleQueued: state.cycleQueued ?? legacyCycleQueued ?? false,
		cycleReason: state.cycleReason ?? legacyCycleReason,
		cycleCheckpointing: state.cycleCheckpointing ?? legacyCycleCheckpointing ?? false,
		cycleNote: state.cycleNote ?? legacyCycleNote,
		stopRequested: state.stopRequested ?? false,
		paused: state.paused ?? false,
		blocked: state.blocked ?? false
	};
}

function isContextThreshold(value: unknown): value is number {
	return typeof value === 'number' && Number.isFinite(value) && value >= 0.1 && value <= 1;
}

function isMaxIterations(value: unknown): value is number {
	return typeof value === 'number' && Number.isInteger(value) && value >= 1;
}

function isCheckpointCapChars(value: unknown): value is number {
	return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function isFinishUpWorkToolLimit(value: unknown): value is number {
	return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function isAutoMode(value: unknown): value is AutoMode {
	return value === 'off' || value === 'on';
}

/** Accept the current string values plus the legacy 'auto' string and boolean (true = on, false = off). */
function normalizeAutoMode(value: unknown): AutoMode | undefined {
	if (isAutoMode(value)) return value;
	if (value === 'auto' || value === true) return 'on';
	if (value === false) return 'off';
}

function isRalphConfig(value: unknown): value is RalphConfig {
	if (!value || typeof value !== 'object') return false;
	const config = value as Partial<RalphConfig>;
	return (
		!!config.contextThresholds &&
		typeof config.contextThresholds === 'object' &&
		Object.values(config.contextThresholds).every(isContextThreshold) &&
		typeof config.dndMode === 'boolean' &&
		isMaxIterations(config.maxIterations) &&
		isCheckpointCapChars(config.maxStalledIterations) &&
		isCheckpointCapChars(config.checkpointCapChars) &&
		typeof config.compactionMode === 'boolean' &&
		isFinishUpWorkToolLimit(config.finishUpWorkToolLimit) &&
		isAutoMode(config.autoMode) &&
		isCycleOn(config.cycleOn) &&
		isCommitPolicy(config.commitPolicy) &&
		isRolloverConfig(config.rollover)
	);
}

/** A saved config missing newer optional fields; normalizeConfig fills the defaults. */
function isRalphConfigPartial(
	value: unknown
): value is Pick<RalphConfig, 'contextThresholds'> & Partial<RalphConfig> & { rotateOn?: unknown; autoApproveDecisions?: boolean } {
	if (!value || typeof value !== 'object') return false;
	const config = value as Partial<RalphConfig> & { rotateOn?: unknown; autoApproveDecisions?: unknown };
	return (
		!!config.contextThresholds &&
		typeof config.contextThresholds === 'object' &&
		Object.values(config.contextThresholds).every(isContextThreshold) &&
		(config.dndMode === undefined || typeof config.dndMode === 'boolean') &&
		(config.autoApproveDecisions === undefined || typeof config.autoApproveDecisions === 'boolean') &&
		(config.maxIterations === undefined || isMaxIterations(config.maxIterations)) &&
		(config.maxStalledIterations === undefined || isCheckpointCapChars(config.maxStalledIterations)) &&
		(config.checkpointCapChars === undefined || isCheckpointCapChars(config.checkpointCapChars)) &&
		(config.compactionMode === undefined || typeof config.compactionMode === 'boolean') &&
		(config.finishUpWorkToolLimit === undefined || isFinishUpWorkToolLimit(config.finishUpWorkToolLimit)) &&
		(config.autoMode === undefined || normalizeAutoMode(config.autoMode) !== undefined) &&
		(config.cycleOn === undefined || isCycleOn(config.cycleOn) || isLegacyCycleOn(config.cycleOn)) &&
		(config.commitPolicy === undefined || isCommitPolicy(config.commitPolicy)) &&
		// Configs saved before the cycle rename carry the per-mode policy under the old key.
		(config.rotateOn === undefined || isCycleOn(config.rotateOn) || isLegacyCycleOn(config.rotateOn)) &&
		// Configs saved before session rollover has no rollover section; migrateRollover fills it.
		(config.rollover === undefined || (typeof config.rollover === 'object' && config.rollover !== null))
	);
}

function isLegacyRalphConfig(value: unknown): value is LegacyRalphConfig {
	if (!value || typeof value !== 'object') return false;
	const config = value as Partial<LegacyRalphConfig>;
	return (
		isContextThreshold(config.contextThreshold) &&
		(config.dndMode === undefined || typeof config.dndMode === 'boolean') &&
		(config.autoApproveDecisions === undefined || typeof config.autoApproveDecisions === 'boolean') &&
		(config.maxIterations === undefined || isMaxIterations(config.maxIterations))
	);
}

function normalizeConfig(value: unknown): RalphConfig | undefined {
	if (isRalphConfig(value)) return value;
	if (isRalphConfigPartial(value)) {
		const { rotateOn: legacyCycleOn, autoApproveDecisions: legacyAutoApprove, ...rest } = value;
		return {
			...rest,
			dndMode: value.dndMode ?? legacyAutoApprove ?? DEFAULT_DND_MODE,
			maxIterations: value.maxIterations ?? DEFAULT_MAX_ITERATIONS,
			maxStalledIterations: value.maxStalledIterations ?? 0,
			checkpointCapChars: value.checkpointCapChars ?? DEFAULT_CHECKPOINT_CAP_CHARS,
			compactionMode: value.compactionMode ?? DEFAULT_COMPACTION_MODE,
			finishUpWorkToolLimit: value.finishUpWorkToolLimit ?? DEFAULT_FINISH_UP_WORK_TOOL_LIMIT,
			autoMode: normalizeAutoMode(value.autoMode) ?? DEFAULT_AUTO_MODE,
			cycleOn: migrateCycleOn(value.cycleOn ?? legacyCycleOn),
			commitPolicy: value.commitPolicy ?? 'task',
			rollover: migrateRollover(value.rollover)
		};
	}
	if (isLegacyRalphConfig(value)) {
		return {
			contextThresholds: { [DEFAULT_MODEL_CONFIG_KEY]: value.contextThreshold },
			dndMode: value.dndMode ?? value.autoApproveDecisions ?? DEFAULT_DND_MODE,
			maxIterations: value.maxIterations ?? DEFAULT_MAX_ITERATIONS,
			maxStalledIterations: 0,
			checkpointCapChars: DEFAULT_CHECKPOINT_CAP_CHARS,
			compactionMode: DEFAULT_COMPACTION_MODE,
			finishUpWorkToolLimit: DEFAULT_FINISH_UP_WORK_TOOL_LIMIT,
			autoMode: DEFAULT_AUTO_MODE,
			cycleOn: { ...LEGACY_CYCLE_ON },
			commitPolicy: 'task',
			rollover: { ...DEFAULT_ROLLOVER }
		};
	}
}

function defaultConfig(): RalphConfig {
	return {
		contextThresholds: {},
		dndMode: DEFAULT_DND_MODE,
		maxIterations: DEFAULT_MAX_ITERATIONS,
		maxStalledIterations: 3,
		checkpointCapChars: DEFAULT_CHECKPOINT_CAP_CHARS,
		compactionMode: DEFAULT_COMPACTION_MODE,
		finishUpWorkToolLimit: DEFAULT_FINISH_UP_WORK_TOOL_LIMIT,
		autoMode: DEFAULT_AUTO_MODE,
		cycleOn: { ...DEFAULT_CYCLE_ON },
		commitPolicy: 'milestone',
		rollover: { ...DEFAULT_ROLLOVER }
	};
}

function modelConfigKey(ctx: ExtensionContext): string {
	return ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : DEFAULT_MODEL_CONFIG_KEY;
}

function contextThresholdFor(config: RalphConfig, ctx: ExtensionContext): number {
	return (
		config.contextThresholds[modelConfigKey(ctx)] ??
		config.contextThresholds[DEFAULT_MODEL_CONFIG_KEY] ??
		DEFAULT_CONTEXT_THRESHOLD
	);
}

function contextThresholdLabel(threshold: number): string {
	// Avoid showing insignificant floating-point precision while retaining a
	// user-entered fractional percentage.
	return `${Number((threshold * 100).toFixed(10))}%`;
}

const thresholdPrefix = 'contextThreshold:';
const configToggle = (enabled: boolean) => enabled ? 'enabled' : 'disabled';
function loopValues(cfg: RalphConfig): Record<string, string> {
	return {
		autoMode: cfg.autoMode,
		dndMode: configToggle(cfg.dndMode),
		commitPolicy: cfg.commitPolicy,
		maxIterations: String(cfg.maxIterations),
		maxStalledIterations: String(cfg.maxStalledIterations),
		checkpointCapChars: String(cfg.checkpointCapChars),
		compactionMode: configToggle(cfg.compactionMode),
		finishUpWorkToolLimit: String(cfg.finishUpWorkToolLimit),
		cycleOnTasks: cfg.cycleOn.tasks,
		cycleOnGoal: cfg.cycleOn.goal,
		cycleOnAuto: cfg.cycleOn.auto,
		rolloverEnabled: configToggle(cfg.rollover.enabled),
		rolloverMaxMB: String(cfg.rollover.maxMB),
		rolloverMaxMessages: String(cfg.rollover.maxMessages),
		...Object.fromEntries(Object.entries(cfg.contextThresholds).map(([key, threshold]) => [thresholdPrefix + key, contextThresholdLabel(threshold)]))
	};
}

function legacyLoopValues(raw: unknown) {
	const config = normalizeConfig(raw);
	if (!config || !isPlainObject(raw)) return {};
	const values = loopValues(config);
	return Object.fromEntries(Object.entries(values).filter(([key]) => {
		if (key.startsWith(thresholdPrefix)) return true;
		if (key.startsWith('cycleOn')) return raw.cycleOn !== undefined || raw.rotateOn !== undefined;
		if (key.startsWith('rollover')) {
			const field = key === 'rolloverEnabled' ? 'enabled' : key === 'rolloverMaxMB' ? 'maxMB' : 'maxMessages';
			return isPlainObject(raw.rollover) && Object.hasOwn(raw.rollover, field);
		}
		return raw[key] !== undefined || (key === 'dndMode' && raw.autoApproveDecisions !== undefined);
	}));
}

function applyLoopValue(cfg: RalphConfig, key: string, value: string): RalphConfig | undefined {
	if (key.startsWith(thresholdPrefix) && value.endsWith('%')) {
		const threshold = Number(value.slice(0, -1)) / 100;
		if (isContextThreshold(threshold)) return { ...cfg, contextThresholds: { ...cfg.contextThresholds, [key.slice(thresholdPrefix.length)]: threshold } };
	}
	const n = Number(value);
	const toggle = value === 'enabled' ? true : value === 'disabled' ? false : undefined;
	switch (key) {
		case 'autoMode': if (isAutoMode(value)) return { ...cfg, autoMode: value }; break;
		case 'dndMode': if (toggle !== undefined) return { ...cfg, dndMode: toggle }; break;
		case 'commitPolicy': if (isCommitPolicy(value)) return { ...cfg, commitPolicy: value }; break;
		case 'maxIterations': if (isMaxIterations(n)) return { ...cfg, maxIterations: n }; break;
		case 'maxStalledIterations': if (value && isCheckpointCapChars(n)) return { ...cfg, maxStalledIterations: n }; break;
		case 'checkpointCapChars': if (value && isCheckpointCapChars(n)) return { ...cfg, checkpointCapChars: n }; break;
		case 'compactionMode': if (toggle !== undefined) return { ...cfg, compactionMode: toggle }; break;
		case 'finishUpWorkToolLimit': if (value && isFinishUpWorkToolLimit(n)) return { ...cfg, finishUpWorkToolLimit: n }; break;
		case 'cycleOnTasks': case 'cycleOnGoal': case 'cycleOnAuto':
			if (value === 'task' || value === 'budget') {
				const mode = key === 'cycleOnTasks' ? 'tasks' : key === 'cycleOnGoal' ? 'goal' : 'auto';
				return { ...cfg, cycleOn: { ...cfg.cycleOn, [mode]: value } };
			}
			break;
		case 'rolloverEnabled': if (toggle !== undefined) return { ...cfg, rollover: { ...cfg.rollover, enabled: toggle } }; break;
		case 'rolloverMaxMB': if (Number.isInteger(n) && n >= 1) return { ...cfg, rollover: { ...cfg.rollover, maxMB: n } }; break;
		case 'rolloverMaxMessages': if (Number.isInteger(n) && n >= 10) return { ...cfg, rollover: { ...cfg.rollover, maxMessages: n } }; break;
	}
}

function numericSettingSubmenu(
	label: string,
	currentValue: string,
	validate: (value: string) => string | undefined,
	done: (selectedValue?: string) => void
) {
	const input = new Input();
	// Feed the initial value through Input so its edit cursor starts at the end.
	input.handleInput(currentValue);
	// SettingsList delegates focus to its submenu, so keep the embedded input's
	// cursor visible while it is open.
	input.focused = true;
	input.onSubmit = (value) => {
		const normalized = value.trim() ? validate(value) : UNSET;
		if (normalized === undefined) return;
		done(normalized);
	};
	input.onEscape = () => done(undefined);

	return {
		render: (width: number) => [
			...new Text(label, 0, 0).render(width),
			...input.render(width),
			...new Text('Enter to save · empty to Unset · Esc to cancel', 0, 0).render(width)
		],
		invalidate: () => input.invalidate(),
		handleInput: (data: string) => input.handleInput(data)
	};
}

function contextUsageFraction(ctx: ExtensionContext): number | undefined {
	const percent = ctx.getContextUsage()?.percent;
	if (percent === null || percent === undefined) return undefined;
	// Pi reports percent as percentage points (e.g. 6.4 for 6.4%), while the
	// Ralph setting is stored as a fraction (e.g. 0.6 for 60%).
	return percent / 100;
}

function rightAlign(line: string, width: number): string {
	const fitted = truncateToWidth(line, width);
	return `${' '.repeat(Math.max(0, width - visibleWidth(fitted)))}${fitted}`;
}

/**
 * Wrap the ' · '-separated status into lines that fit the width, keeping each
 * segment intact so the bar grows to multiple lines instead of truncating.
 */
function wrapStatusSegments(status: string, width: number): string[] {
	const lines: string[] = [];
	let current = '';
	for (const segment of status.split(' · ')) {
		const candidate = current ? `${current} · ${segment}` : segment;
		if (!current || visibleWidth(candidate) <= width) {
			current = candidate;
		} else {
			lines.push(current);
			current = segment;
		}
	}
	if (current) lines.push(current);
	return lines;
}

function formatContextUsage(fraction: number | undefined, threshold: number): string {
	if (fraction === undefined) return `calculating… / ${contextThresholdLabel(threshold)}`;
	const percentage = `${fraction * 100 < 10 ? (fraction * 100).toFixed(1) : Math.round(fraction * 100)}%`;
	return `${percentage} / ${contextThresholdLabel(threshold)}`;
}

function projectConfigPath(cwd: string): string {
	return join(cwd, CONFIG_DIR_NAME, CONFIG_FILE_NAME);
}

/** Global defaults and directory → branch (or "default") overrides. */
interface ScopedConfigStore {
	defaults?: Record<string, unknown>;
	dirs?: Record<string, Record<string, unknown>>;
}

interface RalphConfigStore extends ScopedConfigStore {
	workerModels?: unknown; // Model preferences saved before unified scopes.
	overrides?: unknown; // The only durable source of worker authorization.
}
type WorkerModelProfiles = Partial<Record<'directory' | 'defaults', WorkerModels>>;

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
	!!value && typeof value === 'object' && !Array.isArray(value);

/**
 * Validate the parsed store file; undefined for an unrecognized shape (a
 * corrupt store).
 */
function parseScopedConfig(value: unknown): ScopedConfigStore | undefined {
	if (!isPlainObject(value)) return undefined;
	if (value.defaults !== undefined && !isPlainObject(value.defaults)) return undefined;
	const isDirectories = (dirs: unknown): dirs is NonNullable<ScopedConfigStore['dirs']> => isPlainObject(dirs) && Object.values(dirs).every(isPlainObject);
	if (value.dirs !== undefined && !isDirectories(value.dirs)) return undefined;
	return { defaults: value.defaults, dirs: value.dirs };
}

function parseConfigStore(value: unknown): RalphConfigStore | undefined {
	const scoped = parseScopedConfig(value);
	return scoped && isPlainObject(value) ? { ...scoped, workerModels: value.workerModels, overrides: value.overrides } : undefined;
}

function globalConfigPath(): string {
	return join(getAgentDir(), AUTO_TODO_DIR, GLOBAL_CONFIG_FILE_NAME);
}

async function readConfigStore(path: string): Promise<RalphConfigStore | undefined> {
	try {
		const store = parseConfigStore(JSON.parse(await readFile(path, 'utf8')));
		if (!store) throw new Error('unrecognized configuration store format');
		return store;
	} catch (error) {
		if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined;
		throw error;
	}
}

/** The current git branch of the directory (undefined outside a repository or on a detached HEAD). */
function gitBranch(cwd: string): string | undefined {
	try {
		const branch = execFileSync('git', ['branch', '--show-current'], {
			cwd,
			encoding: 'utf8',
			stdio: ['ignore', 'pipe', 'ignore']
		}).trim();
		return branch.length > 0 ? branch : undefined;
	} catch {
		return undefined;
	}
}

/** The stored config for a directory: the git branch's entry, falling back to the directory's default entry. */
function directoryConfigFor(store: ScopedConfigStore, cwd: string, branch: string | undefined): unknown {
	const dir = store.dirs?.[cwd];
	if (!dir || typeof dir !== 'object') return undefined;
	return (branch && Object.hasOwn(dir, branch) ? dir[branch] : undefined) ?? dir[DEFAULT_BRANCH_KEY];
}

function setDirectoryConfig(store: ScopedConfigStore, cwd: string, key: string, value: unknown) {
	store.dirs = { ...store.dirs, [cwd]: { ...store.dirs?.[cwd], [key]: value } };
}

// Unified settings and the previous Models profiles match the branch exactly.
// A branch called "default" must not share the non-branch directory profile.
function settingsBranchKey(branch: string | undefined): string {
	return branch ? `refs/heads/${branch}` : DEFAULT_BRANCH_KEY;
}

function loadWorkerModelStore(ctx: ExtensionContext, raw: unknown): ScopedConfigStore {
	if (raw === undefined) return {};
	const store = parseScopedConfig(raw);
	if (store) return store;
	ctx.ui.notify('Invalid saved worker-model settings. Check /ralph config → Models.', 'warning');
	return {};
}

function workerProfilesFor(ctx: ExtensionContext, store: ScopedConfigStore, branch: string | undefined): WorkerModelProfiles {
	const readProfile = (models: unknown, scope: string) => {
		if (models === undefined) return undefined;
		try { return workerSettings({ models }).models; }
		catch {
			ctx.ui.notify(`Invalid ${scope} worker models. Check /ralph config → Models.`, 'warning');
			return workerSettings().models;
		}
	};
	return {
		defaults: readProfile(store.defaults, 'global'),
		directory: readProfile(store.dirs?.[ctx.cwd]?.[settingsBranchKey(branch)], 'local')
	};
}

/**
 * Number the task Ralph is currently working on so the status shows an
 * increasing counter (e.g. task 4/12 once three tasks are complete):
 * completed + 1, so the counter tracks work order even when tasks are
 * completed out of order or reference entries are interleaved.
 */
function countTodoTasks(backlog: Backlog, category: string | undefined, goal: boolean) {
	const { open, total } = goal ? backlog.goalPlanCounts(category) : backlog.counts(category);
	return { current: open > 0 ? total - open + 1 : total, total, done: open === 0 && total > 0 };
}

/**
 * The current task number for RalphState, or undefined when no task is
 * current (goal mode with an exhausted plan): task numbers are 1-based.
 */
function currentTaskNumber(current: number): number | undefined {
	return current > 0 ? current : undefined;
}

function hasCompletedTodoItem(baseline: BaselineSnapshot, backlog: Backlog, category?: string): boolean {
	return backlog.counts(category).completed > baseline.completed;
}

/**
 * Identify the tasks completed during the current iteration of a ralph-format
 * backlog, addressed by their position number in the current snapshot. A task
 * counts when its completion timestamp falls in a strictly later second than
 * the iteration baseline (robust to task ids changing when the file is
 * rewritten), or — no timestamp, or same second as the baseline — when it
 * flipped from open to done against the baseline snapshot. A completion
 * timestamp in a strictly earlier second proves the task was done before this
 * iteration. Returns undefined when no task qualifies.
 */
function completedTaskNumbers(
	baseline: BaselineSnapshot,
	backlog: Backlog,
	category: string | undefined,
	baselineTime: number | undefined
): string[] | undefined {
	const previousDone = baseline.ralph && baseline.doneIds !== undefined ? new Set(baseline.doneIds) : undefined;
	const numbers = backlog.taskNumbers(category);
	const completed = backlog
		.listTasks(category)
		.filter((task) => {
			if (!task.done) return false;
			const wasOpenAtBaseline = previousDone !== undefined && !previousDone.has(task.id);
			if (task.completedAt !== null && baselineTime !== undefined) {
				const completedAt = Date.parse(task.completedAt);
				// Completion timestamps are second-granular: only a strictly
				// later second proves this iteration, and only a strictly
				// earlier second proves an earlier one; a same-second
				// timestamp is ambiguous and the baseline diff decides.
				if (completedAt > baselineTime) return true;
				if (completedAt < Math.floor(baselineTime / 1000) * 1000) return false;
			}
			return wasOpenAtBaseline;
		})
		.map((task) => numbers.get(task.id))
		.filter((number): number is string => number !== undefined);
	return completed.length > 0 ? completed : undefined;
}

/** A Ralph backlog is finished when it has no open tasks. */
function isBacklogFinished(backlog: Backlog, category?: string): boolean {
	return backlog.counts(category).open === 0;
}

/**
 * The auto mode's reference entries: "Findings: " notes from earlier
 * iterations are not work items. ralph_todo "next" skips them on the session
 * backlog so an iteration never stalls on a reference entry. (The larger
 * objective is not a "Goal: " task — the auto loop has no goal layer.)
 * The Findings layer is deprecated: prompts no longer create these entries
 * (durable findings go to the project documentation), but existing backlogs
 * may still contain them, so the skip stays for backward compatibility.
 */
function nextTaskPreview(backlog: Backlog, sessionBacklog: boolean, scope?: string): string {
	if (!sessionBacklog) {
		const task = backlog.nextOpenTask(scope);
		return task ? formatNextTask(backlog, task, scope) : `No open tasks remain${scope ? ` in category "${scope}"` : ''}.`;
	}
	// Reference entries such as "Findings: " are not work items.
	const open = backlog.listTasks(scope).filter((task) => !task.done);
	const task = open.find((candidate) => !isReferenceTaskTitle(candidate.title));
	if (task) return formatNextTask(backlog, task, scope);
	return open.length > 0
		? `No open work tasks remain (open reference entries, not work: ${open.map(({ title }) => title).join('; ')}).`
		: 'No open work tasks remain.';
}

function isReferenceTaskTitle(title: string): boolean {
	return title.startsWith('Findings: ');
}

/**
 * Open work tasks in a ralph backlog (reference entries excluded),
 * optionally scoped to a category.
 */
function openWorkTaskCount(backlog: Backlog, category?: string): number {
	return backlog.listTasks(category).filter((task) => !task.done && !isReferenceTaskTitle(task.title)).length;
}

type GoalPhase = 'planning' | 'execution' | 're-evaluation';

/**
 * The goal-loop phase for a backlog: planning (goal open, zero tasks),
 * execution (open tasks), or re-evaluation (goal open, tasks exist, none
 * open). Undefined for backlogs without a goal.
 */
function goalPhaseOf(backlog: Backlog, category?: string): GoalPhase | undefined {
	if (!backlog.goal()) return undefined;
	const counts = backlog.goalPlanCounts(category);
	if (counts.total === 0) return 'planning';
	if (counts.open === 0) return 're-evaluation';
	return 'execution';
}

/**
 * Whether the goal phase changed between two backlog snapshots (both must be
 * ralph backlogs with a goal for a change to be detectable). The goal loop
 * keeps the initial plan and execution together, but crosses into and out
 * of re-evaluation with a fresh context.
 */
function goalPhaseChanged(baseline: BaselineSnapshot, backlog: Backlog, category?: string): boolean {
	const current = goalPhaseOf(backlog, category);
	return baseline.phase !== undefined && current !== undefined && baseline.phase !== current;
}

/**
 * The goal phase at the current baseline (advanced in place after an initial
 * plan-only stop), from the compact snapshot (no
 * file access — safe on hot paths like the status line). Undefined outside a
 * goal loop on a ralph backlog with a goal, so callers fall back to the
 * task-loop prompts.
 */
function baselineGoalPhase(state: RalphState): GoalPhase | undefined {
	return state.mode === 'goal' && state.baseline.ralph ? state.baseline.phase : undefined;
}

/**
 * The goal loop's phase and goal: the phase from the iteration baseline, the
 * goal from the current backlog. At cycle time — the only caller that needs
 * the goal object — the baseline IS the current backlog, so the two agree.
 */
function goalPhase(state: RalphState): { phase: GoalPhase; goal: Goal } | undefined {
	const phase = baselineGoalPhase(state);
	if (phase === undefined) return undefined;
	try {
		const goal = Backlog.open(state.todoPath).goal();
		if (!goal) return undefined;
		return { phase, goal };
	} catch {
		return undefined;
	}
}

/**
 * Write-time checkpoint bloat feedback: the note is stored as written (no
 * destructive truncation of durable state), but the tool result asks for a
 * condensed re-recording — the note is re-injected into every later iteration.
 */
function checkpointOverCapNote(length: number, cap: number): string {
	return ` Your checkpoint is ${length} chars (guideline: ${cap}). Checkpoints are re-injected into every later iteration — re-record a condensed one (changed paths, one-line verification status, failed approaches, single next step).`;
}

/** The goal contract shown to the model in every goal-loop prompt. */
function goalBlock(goal: Goal, checkpointCapChars: number): string {
	const lines = [`The goal (status: ${goal.status}):`];
	if (goal.body) {
		lines.push(goal.body.trim());
		// The re-evaluation iteration verifies "every acceptance criterion":
		// when the body doesn't already label them, say so explicitly so the
		// model derives them from the body instead of missing unlabeled ones.
		if (!/acceptance criteria/i.test(goal.body)) {
			lines.push(
				'Acceptance criteria: the goal body does not label them explicitly — derive them from the goal body (every verifiable requirement counts) and verify each one.'
			);
		}
	}
	if (goal.checkpoint) {
		lines.push(
			`Goal checkpoint (iteration ${goal.checkpointIteration ?? '?'}): ${truncateCheckpoint(goal.checkpoint, checkpointCapChars, 'full note via ralph_goal show')}`,
			'Use these findings to target fresh checks, not as proof that a criterion passes.'
		);
	}
	return lines.join('\n');
}

/**
 * The goal's status in a backlog, or undefined when it has no goal. Used by
 * the goal loop to detect goal completion (done) and the stall state (open).
 */
function goalStatus(backlog: Backlog): GoalStatus | undefined {
	return backlog.goal()?.status;
}

/**
 * Whether the plan grew between two snapshots: a task that is open in the newer
 * snapshot but was not open in the older one (a new task, or a previously
 * completed task re-opened). The goal loop uses this to tell a progress turn
 * (the plan grew) from a stalled one, and to trigger a plan-updated cycle.
 */
function planGrew(baseline: BaselineSnapshot, backlog: Backlog, category?: string): boolean {
	if (!baseline.ralph || baseline.openIds === undefined) return false;
	const previousOpen = new Set(baseline.openIds);
	return backlog.listTasks(category).some((task) => !task.done && !previousOpen.has(task.id));
}

/** An initial plan is durable already. Only later growth or review needs a cut. */
function goalCycleFacts(state: RalphState, current: Backlog) {
	const initialPlan = baselineGoalPhase(state) === 'planning' && goalPhaseOf(current, state.category) === 'execution';
	const checkBoundary = state.mode === 'goal' && !initialPlan;
	return {
		initialPlan,
		planGrew: checkBoundary && planGrew(state.baseline, current, state.category),
		phaseChanged: checkBoundary && goalPhaseChanged(state.baseline, current, state.category)
	};
}

/** Checkbox counts for legacy Markdown TODO text (pre-ralph state entries only). */
function markdownTodoCounts(todo: string): { open: number; total: number; completed: number } {
	const open = (todo.match(/^\s*- \[ \]\s+/gm) ?? []).length;
	const total = (todo.match(/^\s*- \[[ xX]\]\s+/gm) ?? []).length;
	return { open, total, completed: total - open };
}

/**
 * Capture the compact baseline snapshot from a backlog: everything the
 * iteration diff checks need (see BaselineSnapshot) without the text.
 */
function snapshotBaselineFrom(backlog: Backlog, category?: string): BaselineSnapshot {
	const counts = backlog.counts(category);
	const snapshot: BaselineSnapshot = {
		ralph: true,
		completed: counts.completed,
		openIds: backlog.listTasks(category).filter((task) => !task.done).map((task) => task.id),
		doneIds: backlog.listTasks().filter((task) => task.done).map((task) => task.id)
	};
	const phase = goalPhaseOf(backlog, category);
	if (phase) snapshot.phase = phase;
	return snapshot;
}

/**
 * Legacy restore only: rebuild the compact baseline snapshot from a legacy
 * full-text state entry (pre-compact-snapshot sessions persisted the rendered
 * backlog text, including the pre-SQLite Markdown era).
 */
function snapshotBaseline(todo: string, category?: string): BaselineSnapshot {
	if (!isRalphBacklog(todo)) {
		return { ralph: false, completed: markdownTodoCounts(todo).completed };
	}
	try {
		return snapshotBaselineFrom(Backlog.parse(todo), category);
	} catch {
		// Unparseable legacy text: no diff inputs survive; the id sets stay
		// unknown and their checks stay conservative.
		return { ralph: true, completed: 0 };
	}
}

/** Capture the loop-start snapshot: the baseline plus the loop-level diff inputs. */
function snapshotLoopStartFrom(backlog: Backlog, category?: string): LoopStartSnapshot {
	const snapshot: LoopStartSnapshot = { ...snapshotBaselineFrom(backlog, category) };
	snapshot.maxLogEntryId = backlog.listLogEntries().reduce((max, entry) => Math.max(max, entry.id), 0);
	const checkpoints: Record<number, string> = {};
	for (const task of backlog.listTasks(category)) {
		if (task.checkpoint !== null) checkpoints[task.id] = task.checkpoint;
	}
	snapshot.taskCheckpoints = checkpoints;
	snapshot.goalCheckpoint = backlog.goal()?.checkpoint ?? null;
	return snapshot;
}

/** Legacy restore only: rebuild the loop-start snapshot from a legacy full-text state entry. */
function snapshotLoopStart(todo: string, category?: string): LoopStartSnapshot {
	const base = snapshotBaseline(todo, category);
	if (!base.ralph) return { ...base };
	try {
		return snapshotLoopStartFrom(Backlog.parse(todo), category);
	} catch {
		return { ...base };
	}
}

/**
 * The decision tool result already contains the full question and evidence.
 * Keep the persistent editor widget to a short state reminder rather than
 * duplicating that potentially large content.
 */
function decisionWidgetLines(goalReview: boolean): string[] {
	if (goalReview) {
		return [
			'Ralph is paused — awaiting your goal review.',
			'Use /ralph approve to accept the verified goal, or reply with what still needs work.'
		];
	}
	return [
		'Ralph is paused — awaiting your decision.',
		'Review the decision request above, then reply below to continue.',
		'Use /ralph stop to end the loop without deciding.'
	];
}

function formatDecisionMessage(question: string, context?: string): string {
	const quotedQuestion = question
		.trim()
		.split(/\r?\n/)
		.map((line) => `> ${line}`)
		.join('\n');

	return [
		'# Ralph is paused',
		'',
		'## Decision required',
		'',
		quotedQuestion,
		...(context ? ['', '## Proposal, evidence, and options', '', context.trim()] : []),
		'',
		'---',
		'',
		'**Next step:** Reply below with your decision so Ralph can continue.'
	].join('\n');
}

/**
 * Prefix for every prompt Ralph injects as a user message (prompts/prefix.md).
 * It makes the sender explicit so the model does not misattribute these to the
 * human user in its reasoning (e.g. narrating "The user is saying to
 * continue.").
 */
function automatedPrefix(): string {
	return `${renderPrompt('prefix', {})}\n\n`;
}

function progressStart(cwd: string, todoPath: string, config: RalphConfig) {
	const limit = config.maxStalledIterations;
	const source = limit && sourceKey(cwd, todoPath);
	return {
		maxStalledIterations: limit,
		progress: limit ? { streak: 0, scored: 0, seen: source ? [source] : [], reason: 'not yet scored' } : undefined
	};
}

function progressAtHandoff(state: RalphState, current: Backlog, cwd: string) {
	if (!state.maxStalledIterations || !state.cycleQueued || state.progress?.scored === state.iteration) return state.progress;
	const scope = state.mode === 'auto' ? undefined : state.category;
	const done = new Set(state.baseline.doneIds);
	const tasks = current.listTasks(scope);
	const signals = tasks.filter(task => task.done && !done.has(task.id)).map(task => 'done:' + task.id);
	if (state.mode === 'goal' && baselineGoalPhase(state) !== 'execution' && goalPhaseChanged(state.baseline, current, scope)) {
		for (const t of tasks.filter(t => !t.done)) signals.push(evidenceKey('plan', JSON.stringify([t.title, t.body])));
	}
	const source = sourceKey(cwd, state.todoPath);
	if (source) signals.push(source);
	return scoreHandoff(state.progress, state.iteration, signals.concat(state.pendingFindings ?? []));
}

function progressStatus(state?: RalphState) {
	if (!state?.enabled) return '';
	const p = state.progress;
	const stalls = state.maxStalledIterations ? ` · stalled ${p?.streak ?? 0}/${state.maxStalledIterations}${p?.scored ? ' · ' + p.reason : ''}` : '';
	const phase = baselineGoalPhase(state);
	const remaining = state.maxIterations - state.iteration;
	const review = phase === 'planning' || phase === 'execution' ? 1 : 0;
	const minimum = review + (state.cycleOn === 'task' ? Math.max(0, (state.baseline.openIds?.length ?? 0) - 1) : 0);
	return stalls + (minimum > remaining ? ` · need ≥${minimum} more contexts${review ? ' including goal review' : ''}` : '');
}

function activeTask(state: RalphState, backlog: Backlog) {
	if (state.activeTaskId === undefined) return;
	return backlog.listTasks(state.mode === 'auto' ? undefined : state.category)
		.find(t => t.id === state.activeTaskId && !t.done && t.title === state.activeTaskTitle);
}

function worktreeNote(cwd: string): string {
	try {
		const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', timeout: 2000, stdio: 'pipe' }).trimEnd();
		const head = git('rev-parse', '--short', 'HEAD');
		const changed = git('status', '--short', '--untracked-files=normal');
		return `At handoff: HEAD ${head}; ${changed ? 'changed paths (may include unrelated work):\n' + changed.slice(0, 800) : 'clean worktree'}`;
	} catch { return 'Git state unavailable at handoff; check local edits.'; }
}

function resumePacket(state: RalphState): string {
	if (!state.checkpointHandoff || !state.activeTaskId) return '';
	const backlog = Backlog.open(state.todoPath);
	const scope = state.mode === 'auto' ? undefined : state.category;
	const task = activeTask(state, backlog);
	if (!task?.checkpoint) return '';
	const detail = formatNextTask(backlog, {
		...task,
		body: task.body && task.body.length > 4000 ? task.body.slice(0, 4000) + '… Read full details with ralph_todo list task before completion.' : task.body,
		checkpoint: truncateCheckpoint(task.checkpoint, state.checkpointCapChars, 'full note via ralph_todo next')
	}, scope);
	return [detail, state.worktreeNote, `${openWorkTaskCount(backlog, scope)} tasks remaining including this one.`].filter(Boolean).join('\n');
}

function afterCompletion(state: RalphState, moreWork: boolean): string {
	const stop = state.cycleOn === 'task' || state.cycleQueued || state.stopRequested || !moreWork;
	if (state.commitPolicy === 'manual') {
		return stop ? 'Leave changes uncommitted, then stop working.' : 'Leave changes uncommitted. Continue with the next open task.';
	}
	if (stop) return 'Commit completed, verified work locally if needed, then stop working.';
	return (state.commitPolicy === 'task'
		? 'Commit the verified task locally if needed. '
		: 'Commit locally if this closes a verified milestone; otherwise keep related work together. ') +
		'Continue with the next open task.';
}

function iterationPrompt(state: RalphState, reason?: CycleReason): string {
	return automatedPrefix() + iterationPromptBody(state, reason);
}

function iterationPromptBody(state: RalphState, reason?: CycleReason): string {
	if (!state.baseline.ralph) {
		throw new Error('Ralph loop state has a non-ralph baseline; restart the loop on a ralph-format backlog.');
	}
	const isAuto = state.mode === 'auto';
	const decisionNote = renderPrompt('decision-note', { dndMode: state.dndMode });
	const cycleNoteClause = state.cycleNote ? ` because: ${state.cycleNote}` : '';
	const contextNote = isAuto
		? renderPrompt('context-note-auto', {
				reason: reason ?? 'first',
				cycleNoteClause,
				checkpointHandoff: state.checkpointHandoff === true
			})
		: renderPrompt('context-note', { reason: reason ?? 'first', cycleNoteClause });
	const closeStep = renderPrompt('close-step', { policy: state.commitPolicy, task: state.cycleOn === 'task' });

	const goalInfo = goalPhase(state);
	const categoryScope = state.category ? ` in category "${state.category}"` : '';
	// One consolidated template for all five iteration prompts (auto, ralph,
	// goal planning/execution/re-evaluation); variables for the branches not
	// taken are empty strings.
	return renderPrompt('iteration', {
		loopWord: isAuto ? 'auto loop' : goalInfo ? 'goal loop' : 'loop',
		isAuto,
		isGoal: goalInfo !== undefined,
		phase: goalInfo?.phase ?? '',
		contextNote,
		category: String(state.category),
		backlogNote: 'The backlog is accessible with the ralph_todo tool.',
		goalBlock: goalInfo ? goalBlock(goalInfo.goal, state.checkpointCapChars) : '',
		categoryScope: isAuto ? '' : categoryScope,
		resumePacket: resumePacket(state),
		closeStep,
		decisionNote
	});
}

/**
 * Compact summary of the progress made in the current loop, re-derived by
 * diffing the backlog against the snapshot taken when the loop started:
 * tasks completed in this loop (titles only — the completion log entries
 * stay in the backlog), tasks checkpointed in this loop, and the goal
 * checkpoint when it changed. Tasks completed before the loop started stay
 * out. Used as the text of the ralph-provided compaction at each cycle
 * and as the visible custom message injected at the start of each fresh
 * Ralph iteration. At cycles it is sent before the context boundary, so
 * it stays in the session (audit trail, TUI) but is dropped from the model
 * context — the model checks its own progress with the ralph_todo/ralph_goal
 * tools.
 */
function completionSummary(backlog: Backlog, loopStart: LoopStartSnapshot, category: string | undefined, checkpointCapChars: number): string | undefined {
	const hasBaseline = loopStart.ralph;
	const baselineDone = hasBaseline ? new Set(loopStart.doneIds ?? []) : undefined;
	const baselineCheckpoints = hasBaseline ? (loopStart.taskCheckpoints ?? {}) : undefined;
	const baselineGoalCheckpoint = hasBaseline ? (loopStart.goalCheckpoint ?? null) : null;
	const newEntriesByTask = new Map<number, CompletionEntry[]>();
	for (const entry of backlog.listLogEntries()) {
		if (hasBaseline && loopStart.maxLogEntryId !== undefined && entry.id <= loopStart.maxLogEntryId) continue;
		const list = newEntriesByTask.get(entry.taskId) ?? [];
		list.push(entry);
		newEntriesByTask.set(entry.taskId, list);
	}
	const numbers = backlog.taskNumbers(category);
	const completionLines: string[] = [];
	const checkpointLines: string[] = [];
	backlog.listTasks(category).forEach((task, index) => {
		const number = numbers.get(task.id) ?? String(index + 1);
		const newEntries = newEntriesByTask.get(task.id) ?? [];
		const wasDone = baselineDone !== undefined && baselineDone.has(task.id);
		if (task.done && (!wasDone || newEntries.some((entry) => entry.kind === 'done'))) {
			// Title only: the completion log entries (outcome, evidence,
			// verification) stay durable in the backlog's completion log; the
			// summary is a compact progress list for the TUI/audit trail.
			completionLines.push(`${number}. ${task.title}`);
		}
		const previousCheckpoint = baselineCheckpoints !== undefined ? (baselineCheckpoints[task.id] ?? null) : null;
		// A done task's completion log entry supersedes its checkpoint; the
		// checkpoint only carries live state while the task is open.
		if (!task.done && task.checkpoint !== null && task.checkpoint !== previousCheckpoint) {
			checkpointLines.push(
				`${number}. ${task.title}: checkpoint${task.checkpointIteration ? ` (iteration ${task.checkpointIteration})` : ''}: ${truncateCheckpoint(task.checkpoint, checkpointCapChars, 'full note via ralph_todo')}`
			);
		}
	});
	const goal = backlog.goal();
	const goalCheckpoint = goal?.checkpoint ?? null;
	if (goalCheckpoint !== null && goalCheckpoint !== baselineGoalCheckpoint) {
		checkpointLines.push(
			`Goal: checkpoint${goal?.checkpointIteration ? ` (iteration ${goal.checkpointIteration})` : ''}: ${truncateCheckpoint(goalCheckpoint, checkpointCapChars, 'full note via ralph_goal show')}`
		);
	}
	if (completionLines.length === 0 && checkpointLines.length === 0) return undefined;
	const parts = [
		completionLines.length > 0 ? `Completed in this loop:\n${completionLines.join('\n')}` : undefined,
		checkpointLines.length > 0 ? `Checkpoints in this loop:\n${checkpointLines.join('\n')}` : undefined
	].filter((part): part is string => part !== undefined);
	return `Ralph loop: progress in this loop, from the backlog's completion log and checkpoints:\n\n${parts.join('\n\n')}`;
}

/**
 * Sent when a paused loop is resumed by a typed user message without a pending
 * cycle: the current iteration continues from the durable state instead of
 * starting over, and the user's message is extra info for the loop.
 * Deliberately NOT prefixed with the automated-instruction banner: the text
 * is the user's own words, and the heavy "not from the human user" banner
 * misattributed the sender and primed small models to confabulate repeated
 * resends (session 01a0ebf9: "for the 17th time, via a resume note").
 */
function resumeWithExtraInfoPrompt(extraInfo: string): string {
	return renderPrompt('resume-extra-info', { extraInfo });
}

/** Planning or review can select work before the iteration's baseline changes. */
function tasklessGoal(state: RalphState, taskTotal: number): boolean {
	// The handoff verifier prefers the selected task over the goal, even in
	// a turn that began in re-evaluation. Prompt for the same checkpoint.
	if (state.activeTaskId !== undefined) return false;
	const phase = baselineGoalPhase(state);
	return phase === 're-evaluation' || (phase === 'planning' && !taskTotal);
}

function recordingPromptFor(state: RalphState, taskTotal: number): string {
	const reason = state.cycleReason;
	if (reason === 'completed-task') return completionRecordingPrompt(state);
	if (reason === 'plan-updated') return planRecordingPrompt();
	if (reason !== 'phase-changed' && tasklessGoal(state, taskTotal)) return contextCheckpointPrompt(state);
	return finishUpPrompt(state, reason ?? 'context-limit');
}

function contextCheckpointPrompt(state: RalphState): string {
	return automatedPrefix() + contextCheckpointPromptBody(state);
}

function contextCheckpointPromptBody(state: RalphState): string {
	if (!state.baseline.ralph) {
		throw new Error('Ralph loop state has a non-ralph baseline; restart the loop on a ralph-format backlog.');
	}
	// Task-less goal iterations (planning/re-evaluation) have no task to
	// checkpoint: the goal carries the durable state instead.
	const phase = baselineGoalPhase(state);
	return renderPrompt('context-checkpoint', { isGoal: phase !== undefined && phase !== 'execution' });
}

/**
 * The cycle finish-up prompt: sent as the dedicated finish-up turn when the
 * iteration reaches its context budget, or when the goal phase changes.
 * Finishing the handoff matters more than a clean state: the model may leave
 * the code in a bad state and records the remaining work (updating the
 * in-progress task, adding todos for genuinely new work) for the next
 * iteration; completed work gets its completion log entry and its
 * local commit (broken or half-done work does not). The auto loop adds the
 * findings line (durable findings go to the project documentation). The
 * settled turn starts the fresh iteration.
 */
function finishUpPrompt(
	state: RalphState,
	reason: 'context-limit' | 'phase-changed' | 'model-requested' | 'iteration-ended' | 'loop-escape'
): string {
	const isAuto = state.mode === 'auto';
	// Legacy sessions may still require the task-body handoff.
	const checkpointHandoff = state.checkpointHandoff === true;
	// The auto loop records its todos in the session category; the other loops
	// in their scoped category (or the work's own category when unscoped).
	const categoryClause =
		state.category !== undefined ? ` in category "${state.category}"` : isAuto ? '' : ', and the category of the work';
	const batchCategoryClause =
		state.category !== undefined ? `, category "${state.category}"` : isAuto ? ', session category' : ', category of the work';
	const cycleNoteClause = state.cycleNote ? ` because: ${state.cycleNote}` : '';
	const opening = renderPrompt('finish-up-opening', { reason, cycleNoteClause });
	return `${automatedPrefix()}${renderPrompt('finish-up', {
		opening,
		categoryClause,
		batchCategoryClause,
		isAuto,
		manual: state.commitPolicy === 'manual',
		checkpointHandoff
	})}`;
}

/**
 * Sent as the dedicated progress-recording turn before a fresh iteration after
 * a completed task: the completion record and the local commit must exist before
 * the next iteration starts.
 */
function completionRecordingPrompt(state: RalphState): string {
	return automatedPrefix() + completionRecordingPromptBody(state);
}

function completionRecordingPromptBody(state: RalphState): string {
	const numbers = state.completedTasks ?? [];
	if (numbers.length > 0) {
		const singular = numbers.length === 1;
		const target = singular ? `task ${numbers[0]}` : `tasks ${numbers.join(', ')}`;
		const intro = singular
			? `A Ralph TODO task was just completed: ${target}.`
			: `Ralph TODO tasks were just completed: ${target}.`;
		return renderPrompt('completion-recording', {
			intro,
			manual: state.commitPolicy === 'manual',
			target
		});
	}
	// Degenerate case: neither the completion timestamps nor the baseline diff
	// named the task (e.g. a hand-written completion record without a timestamp
	// while task ids shifted). The model completed the task in the previous
	// turn, so it knows which one.
	return renderPrompt('completion-recording', {
		intro: 'A Ralph TODO task was just completed.',
		manual: state.commitPolicy === 'manual',
		target: 'the task you just completed'
	});
}

/**
 * Sent as the dedicated recording turn before a fresh iteration after the goal
 * plan grew: the current task's progress is checkpointed (no commit: the
 * backlog is durable outside the repo), but no completion log entry is written
 * because no task was completed in the turn.
 */
function planRecordingPrompt(): string {
	return `${automatedPrefix()}${renderPrompt('plan-recording', {})}`;
}

/** Parse command arguments, supporting quoted paths that contain spaces. */
function parseCommandArguments(args: string): string[] | undefined {
	const values: string[] = [];
	let index = 0;

	while (index < args.length) {
		while (/\s/.test(args[index] ?? '')) index += 1;
		if (index >= args.length) break;

		const quote = args[index];
		if (quote === '"' || quote === "'") {
			const end = args.indexOf(quote, index + 1);
			if (end === -1) return undefined;
			values.push(args.slice(index + 1, end));
			index = end + 1;
			if (index < args.length && !/\s/.test(args[index])) return undefined;
			continue;
		}

		const end = args.slice(index).search(/\s/);
		if (end === -1) {
			values.push(args.slice(index));
			break;
		}
		values.push(args.slice(index, index + end));
		index += end;
	}

	return values;
}

interface GoalDraft {
	body: string;
	returnedToChat: boolean;
}

// Before draft entries existed, only the tool's reply retained the reviewed
// text. Recover it on an explicit /ralph draft, never as permission to start.
function legacyDraft(ctx: ExtensionContext): string | undefined {
	const branch = ctx.sessionManager.getBranch();
	if (branch.some(entry => entry.type === 'custom' && entry.customType === DRAFT_TYPE)) return;
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i]!;
		if (entry.type !== 'message') continue;
		const message = entry.message;
		if (message.role !== 'toolResult' || message.toolName !== 'ralph_goal' || message.isError) continue;
		const action = (message.details as { action?: unknown } | undefined)?.action;
		if (action !== 'draft' && action !== 'propose') continue;
		const result = message.content.find(part => part.type === 'text')?.text;
		if (!result || !/^(?:Start cancelled\. )?Goal draft (?:\(not started\)\.|only — no goal saved\.)/.test(result)) return;
		const separator = result.indexOf('\n\n');
		return separator < 0 ? undefined : result.slice(separator + 2).trim();
	}
}

function blocksGoalDraft(status: GoalStatus | undefined): boolean {
	return status === 'open' || status === 'claimed';
}

function proposalSnapshot(backlog: Backlog): string {
	// The text representation omits SQLite-only verification receipts.
	return evidenceKey('proposal', JSON.stringify([backlog.render(), backlog.goal(), backlog.goalHistoryCount()]));
}

interface ConfirmedGoal {
	/** State is replaced on every transition. Only this exact loop may be switched. */
	source: RalphState | undefined;
	body: string;
	todoPath: string;
	snapshot: string;
	configuredCommitPolicy: CommitPolicy;
	commitPolicy: CommitPolicy;
}

interface RalphStartFiles {
	category?: string;
	/** Start the goal loop instead of the task loop. */
	goal: boolean;
}

/** Parse the start options; the backlog is always the session's ralph file. */
function parseStartFiles(args: string[]): RalphStartFiles | undefined {
	let category: string | undefined;
	let goal = false;

	for (let index = 0; index < args.length; index += 1) {
		const option = args[index];
		if (option === '--goal') {
			if (goal) return undefined;
			goal = true;
			continue;
		}
		if (option !== '--category') return undefined;
		const path = args[index + 1];
		if (!path || path.startsWith('--')) return undefined;
		category = path;
		index += 1;
	}

	return { category, goal };
}

interface RalphSetGoalArgs {
	goalFile: string;
}

/** Parse `set-goal <goal-file>`. */
function parseSetGoalArgs(args: string[]): RalphSetGoalArgs | undefined {
	let goalFile: string | undefined;
	for (const arg of args) {
		if (arg.startsWith('--')) return undefined;
		if (goalFile) return undefined;
		goalFile = arg;
	}
	if (!goalFile) return undefined;
	return { goalFile };
}

/**
 * The goal text of a set-goal file: the whole file, trimmed (a leading `# `
 * H1 marker on the first line is stripped).
 */
function goalFromFile(text: string): string | undefined {
	const trimmed = text.trim();
	if (!trimmed) return undefined;
	const lines = trimmed.split(/\r?\n/);
	// A leading H1 heading marker is stripped; the text stays the goal's
	// first line.
	const h1 = lines[0]!.match(/^#\s+(.*)$/);
	if (h1) lines[0] = h1[1]!;
	const body = lines.join('\n').trim();
	return body || undefined;
}

interface SetGoalOutcome {
	ok: boolean;
	level: 'info' | 'warning' | 'error';
	message: string;
}

/**
 * Set the single goal of a ralph-format backlog from a goal file. The target
 * backlog is the active loop's backlog, else the session's ralph file (the
 * backlog is created when missing, like `pi --ralph-goal`). An existing goal
 * must be open (a claimed or done goal must be resolved first); setting
 * replaces the goal's body.
 */
async function setGoalFromFile(
	cwd: string,
	loopState: RalphState | undefined,
	args: RalphSetGoalArgs,
	todoPath: string
): Promise<SetGoalOutcome> {
	const goalPath = resolveProjectFile(cwd, args.goalFile);
	if (!goalPath) {
		return { ok: false, level: 'warning', message: 'The goal file must be a relative file inside the project' };
	}
	const outName = todoPath;
	let text: string;
	try {
		text = await readFile(goalPath, 'utf8');
	} catch (error) {
		return { ok: false, level: 'error', message: `Could not read ${args.goalFile}: ${error instanceof Error ? error.message : String(error)}` };
	}
	const goal = goalFromFile(text);
	if (!goal) {
		return {
			ok: false,
			level: 'error',
			message: `No goal in ${args.goalFile}: the file must not be empty`
		};
	}
	let backlog: Backlog;
	try {
		backlog = Backlog.open(todoPath);
	} catch (error) {
		if (isMissingFileError(error)) {
			backlog = Backlog.empty();
		} else {
			return { ok: false, level: 'error', message: `${outName} is not a ralph-format backlog` };
		}
	}
	const existing = backlog.goal();
	if (existing && existing.status !== 'open') {
		return {
			ok: false,
			level: 'warning',
			message: `The goal is ${existing.status} — resolve it first (confirm or withdraw a claimed goal, delete a done goal), then set the new goal`
		};
	}
	backlog.setGoal(goal);
	try {
		backlog.save(todoPath);
	} catch (error) {
		return { ok: false, level: 'error', message: `Could not write ${outName}: ${error instanceof Error ? error.message : String(error)}` };
	}
	const set = existing
		? `Replaced the goal in ${outName}`
		: `Set the goal in ${outName}`;
	if (loopState?.enabled && loopState.todoPath === todoPath) {
		return {
			ok: true,
			level: 'info',
			message: `${set}. ${
				loopState.mode === 'goal'
					? 'The active goal loop picks it up from the next iteration.'
					: 'The active task loop is unaffected.'
			}`
		};
	}
	return { ok: true, level: 'info', message: `${set}. Start the goal loop with: /ralph start --goal` };
}

/**
 * The goal for `pi --ralph-goal <value>`: a value that resolves to an
 * existing file inside the project is read as a goal file (the set-goal
 * rules apply: whole file is the goal, leading H1 marker stripped); anything
 * else is the goal text itself.
 */
async function goalFromFlagValue(
	cwd: string,
	value: string
): Promise<{ ok: true; goal: string } | { ok: false; message: string }> {
	const text = value.trim();
	if (!text) {
		return { ok: false, message: 'Usage: pi --ralph-goal <goal-text | goal-file.md>' };
	}
	const goalPath = resolveProjectFile(cwd, text);
	if (goalPath && (await pathExists(goalPath))) {
		let fileText: string;
		try {
			fileText = await readFile(goalPath, 'utf8');
		} catch (error) {
			return { ok: false, message: `Could not read ${text}: ${error instanceof Error ? error.message : String(error)}` };
		}
		const goal = goalFromFile(fileText);
		if (!goal) {
			return { ok: false, message: `No goal in ${text}: the file must not be empty` };
		}
		return { ok: true, goal };
	}
	return { ok: true, goal: text };
}

/**
 * Set (or replace) the goal of the session's ralph file for `pi --ralph-goal`
 * — the backlog is created when missing. An existing goal that is not open
 * must be resolved first (set-goal rules).
 */
async function setSessionGoalForFlag(todoPath: string, goal: string): Promise<SetGoalOutcome> {
	let backlog: Backlog;
	try {
		backlog = Backlog.open(todoPath);
	} catch (error) {
		if (isMissingFileError(error)) {
			backlog = Backlog.empty();
		} else {
			return { ok: false, level: 'error', message: `${todoPath} is not a ralph-format backlog — delete or replace it first` };
		}
	}
	const existing = backlog.goal();
	if (existing && existing.status !== 'open') {
		return {
			ok: false,
			level: 'warning',
			message: `The goal is ${existing.status} — resolve it first (confirm or withdraw a claimed goal, delete a done goal), then set the new goal`
		};
	}
	backlog.setGoal(goal);
	try {
		backlog.save(todoPath);
	} catch (error) {
		return { ok: false, level: 'error', message: `Could not write ${todoPath}: ${error instanceof Error ? error.message : String(error)}` };
	}
	return { ok: true, level: 'info', message: existing ? `Replaced the goal in ${todoPath}` : `Set the goal in ${todoPath}` };
}

/** The context threshold (fraction) for `pi --ralph-max-context <percent>`: 0 < percent <= 100. */
function contextThresholdFromFlagValue(value: string): number | undefined {
	const parsed = Number.parseFloat(value.trim());
	if (!Number.isFinite(parsed) || parsed <= 0 || parsed > 100) return undefined;
	return parsed / 100;
}

/** The cycle policy for `pi --ralph-cycle <task|budget>`. */
function cycleOnFromFlagValue(value: string): CycleOnPolicy | undefined {
	const trimmed = value.trim();
	return isCycleOnPolicy(trimmed) ? trimmed : undefined;
}

/** Restrict generated Ralph documents to files below the project root. */
function resolveProjectFile(cwd: string, file: string): string | undefined {
	if (!file || isAbsolute(file)) return undefined;
	const path = resolve(cwd, file);
	const pathFromProject = relative(cwd, path);
	if (!pathFromProject || pathFromProject === '..' || pathFromProject.startsWith('../') || pathFromProject.startsWith('..\\')) {
		return undefined;
	}
	return path;
}

async function pathExists(path: string): Promise<boolean> {
	try {
		await access(path);
		return true;
	} catch {
		return false;
	}
}

/** True when the error is a missing file (ENOENT). */
function isMissingFileError(error: unknown): boolean {
	return error instanceof Error && (error as { code?: unknown }).code === 'ENOENT';
}

/**
 * Inspect an init output target before writing (ralph_todo action "init") to
 * decide whether the file can be created, already holds a ralph backlog (init
 * is idempotent on it), or must not be replaced.
 */
async function inspectInitTarget(path: string): Promise<
	| { kind: 'missing' }
	| { kind: 'exists'; ralph: boolean }
> {
	if (!(await pathExists(path))) return { kind: 'missing' };
	try {
		Backlog.open(path);
		return { kind: 'exists', ralph: true };
	} catch (error) {
		if (isMissingFileError(error)) return { kind: 'missing' };
		return { kind: 'exists', ralph: false };
	}
}

interface RalphImportArgs {
	input: string;
	force: boolean;
	category?: string;
	/** Import every task (open and completed) instead of open tasks only. Ralph-format sources only. */
	all?: boolean;
	/** Import the goal only (no tasks). Ralph-format sources only. */
	goal?: boolean;
}

/** Parse `/ralph import <file.md|session-id|ralph-file> [--category name] [--all | --goal] [--force]`. */
function parseImportArgs(args: string[]): RalphImportArgs | undefined {
	let input: string | undefined;
	let category: string | undefined;
	let force = false;
	let all = false;
	let goal = false;
	let index = 0;
	for (; index < args.length; index += 1) {
		const arg = args[index];
		if (arg === '--force') {
			if (force) return undefined;
			force = true;
		} else if (arg === '--all') {
			if (all || goal) return undefined;
			all = true;
		} else if (arg === '--goal') {
			if (goal || all) return undefined;
			goal = true;
		} else if (arg === '--category') {
			const value = args[index + 1];
			if (!value || value.startsWith('--') || category !== undefined) return undefined;
			category = value;
			index += 1;
		} else if (arg.startsWith('--')) {
			return undefined;
		} else if (input === undefined) {
			input = arg;
		} else {
			return undefined;
		}
	}
	if (!input) return undefined;
	return { input, force, category, all: all || undefined, goal: goal || undefined };
}

/** Suggest a category name from a todo filename: TODO.md → General, TODO_EMAIL.md → Email. */
function suggestCategory(input: string): string {
	const stem = input.replace(/\.md$/i, '').replace(/^todo[_-]?/i, '');
	if (!stem) return 'General';
	return stem
		.split(/[_\-\s]+/)
		.filter(Boolean)
		.map((word) => word[0]!.toUpperCase() + word.slice(1).toLowerCase())
		.join(' ');
}

/**
 * The session category of an auto-mode loop: named after the pi session when
 * it has a name (spaces are fine: the ralph format quotes such list names);
 * unnamed sessions use "General". A loop restarted in the same session
 * continues the existing category instead of starting a new one.
 */
function autoCategoryName(sessionName?: string): string {
	const name = sessionName?.trim() ?? '';
	return name === '' || name === '-' ? 'General' : name;
}

type RalphImportOutcome =
	| {
			ok: true;
			outName: string;
			/** The stamped category; undefined when the source tasks' own categories are preserved. */
			category?: string;
			merged?: { tasks: number; logEntries: number; goal: boolean };
			counts: { open: number; total: number };
	  }
	| { ok: false; level: 'warning' | 'error'; message: string };

/**
 * Import a Markdown TODO file into the session's ralph backlog. Shared by the
 * `/ralph import` command and the ralph_todo "import" action so both stay in
 * sync. Existing ralph-format content is merged into; the recorded import
 * sources (M source records) prevent importing the same file twice.
 */
async function importMarkdownBacklog(
	cwd: string,
	input: string,
	outPath: string,
	options: { category?: string; force?: boolean }
): Promise<RalphImportOutcome> {
	const inputPath = resolveProjectFile(cwd, input);
	if (!inputPath) {
		return { ok: false, level: 'warning', message: 'Ralph import paths must be relative files inside the project' };
	}
	const outName = outPath;
	if (!/\.md$/i.test(input)) {
		return { ok: false, level: 'warning', message: `Ralph import only accepts Markdown TODO files (.md); ${input} is not one.` };
	}
	// Imports always stamp a category: uncategorized tasks are invisible in the
	// home view's list rows. An omitted or empty category falls back to a
	// name derived from the file name (TODO_EMAIL.md → Email).
	const category = options.category?.trim() || suggestCategory(input);
	let markdown: string;
	try {
		markdown = await readFile(inputPath, 'utf8');
	} catch (error) {
		return { ok: false, level: 'error', message: `Could not read ${input}: ${error instanceof Error ? error.message : String(error)}` };
	}
	if (isRalphBacklog(markdown)) {
		return { ok: false, level: 'warning', message: `${input} is already a ralph-format backlog; nothing to import.` };
	}
	let imported: Backlog;
	try {
		imported = Backlog.fromMarkdown(markdown, { category });
	} catch (error) {
		return { ok: false, level: 'error', message: `Could not import ${input}: ${error instanceof Error ? error.message : String(error)}` };
	}
	const sourceId = relative(cwd, inputPath) || inputPath;
	let target: Backlog | undefined;
	let merged: { tasks: number; logEntries: number; goal: boolean } | undefined;
	if (await pathExists(outPath)) {
		let existing: Backlog | undefined;
		try {
			existing = Backlog.open(outPath);
		} catch {
			existing = undefined;
		}
		if (existing) {
			if (existing.sources().includes(sourceId)) {
				return {
					ok: false,
					level: 'warning',
					message: `${input} was already imported into ${outName} (its source is recorded in the backlog). Remove its tasks manually to re-import it.`
				};
			}
			try {
				merged = existing.mergeFrom(imported, { category });
			} catch (error) {
				return { ok: false, level: 'error', message: `Could not merge ${input} into ${outName}: ${error instanceof Error ? error.message : String(error)}` };
			}
			existing.addSource(sourceId);
			target = existing;
		} else if (!options.force) {
			return { ok: false, level: 'warning', message: `Refusing to replace existing ${outName} (it is not a ralph-format backlog). Use force to overwrite.` };
		}
	}
	if (!target) {
		target = imported;
		target.addSource(sourceId);
	}
	try {
		target.save(outPath);
	} catch (error) {
		return { ok: false, level: 'error', message: `Could not write ${outPath}: ${error instanceof Error ? error.message : String(error)}` };
	}
	return { ok: true, outName, category, merged, counts: target.counts() };
}

/**
 * Resolve a ralph import source (a session id or a ralph-format file path) to
 * a file on disk. A bare token (no path separator, no .db/.ralph extension) is
 * treated as a session id: it matches <agent dir>/ralph/<id>.db exactly, or a
 * unique prefix of an existing session file. Anything else is a file path
 * (absolute, or relative to the project).
 */
function resolveRalphSourcePath(cwd: string, input: string): { path?: string; error?: string } {
	const ralphDir = join(getAgentDir(), AUTO_TODO_DIR);
	const looksLikePath =
		isAbsolute(input) || input.includes('/') || input.includes('\\') || /\.db$/i.test(input) || /\.ralph$/i.test(input);
	if (looksLikePath) {
		return { path: isAbsolute(input) ? input : resolve(cwd, input) };
	}
	// Session id: exact match first, then a unique prefix.
	const exact = join(ralphDir, `${input}.db`);
	if (existsSync(exact)) return { path: exact };
	let names: string[] = [];
	try {
		names = readdirSync(ralphDir);
	} catch {
		names = [];
	}
	const matches = names.filter((name) => name.endsWith('.db') && name.slice(0, -3).startsWith(input));
	if (matches.length === 1) return { path: join(ralphDir, matches[0]!) };
	if (matches.length > 1) {
		return { error: `ambiguous session id "${input}" (matches: ${matches.sort().join(', ')})` };
	}
	return { error: `no session backlog found for "${input}"` };
}

/**
 * Import a ralph-format backlog (a session's ralph file or a ralph-format file)
 * into the session's ralph backlog. `tasks` selects which tasks are copied
 * ('open' by default, 'all' for open and completed, 'none' for none); `goal`
 * copies the source's goal. Categories are preserved unless a category is
 * given (which stamps every copied task). The resolved source is recorded so
 * the same source is not imported twice (bypassed by force).
 */
async function importRalphBacklog(
	cwd: string,
	input: string,
	outPath: string,
	options: { category?: string; force?: boolean; tasks?: 'none' | 'open' | 'all'; goal?: boolean }
): Promise<RalphImportOutcome> {
	const outName = outPath;
	const resolved = resolveRalphSourcePath(cwd, input);
	if (resolved.error || !resolved.path) {
		return { ok: false, level: 'warning', message: resolved.error ?? `Could not resolve ralph source ${input}` };
	}
	const srcPath = resolved.path;
	let source: Backlog;
	try {
		source = Backlog.open(srcPath);
	} catch (error) {
		if (isMissingFileError(error)) {
			return { ok: false, level: 'error', message: `No ralph backlog at ${srcPath}` };
		}
		return {
			ok: false,
			level: 'warning',
			message: `${srcPath} is not a ralph-format backlog: ${error instanceof Error ? error.message : String(error)}`
		};
	}
	const sourceId = srcPath;
	const selection = { category: options.category, tasks: options.tasks ?? 'open', goal: options.goal ?? false };
	let target: Backlog | undefined;
	let merged: { tasks: number; logEntries: number; goal: boolean } | undefined;
	if (await pathExists(outPath)) {
		let existing: Backlog | undefined;
		try {
			existing = Backlog.open(outPath);
		} catch {
			existing = undefined;
		}
		if (existing) {
			if (existing.sources().includes(sourceId) && !options.force) {
				return {
					ok: false,
					level: 'warning',
					message: `${input} was already imported into ${outName} (its source is recorded in the backlog). Use --force to import it again.`
				};
			}
			if (options.goal && existing.goal() && !options.force) {
				return { ok: false, level: 'warning', message: `${outName} already has a goal. Use --force to replace it.` };
			}
			try {
				merged = existing.mergeFrom(source, selection);
			} catch (error) {
				return {
					ok: false,
					level: 'error',
					message: `Could not merge ${input} into ${outName}: ${error instanceof Error ? error.message : String(error)}`
				};
			}
			existing.addSource(sourceId);
			target = existing;
		} else if (!options.force) {
			return {
				ok: false,
				level: 'warning',
				message: `Refusing to replace existing ${outName} (it is not a ralph-format backlog). Use --force to overwrite.`
			};
		}
	}
	if (!target) {
		target = Backlog.empty();
		merged = target.mergeFrom(source, selection);
		target.addSource(sourceId);
	}
	try {
		target.save(outPath);
	} catch (error) {
		return {
			ok: false,
			level: 'error',
			message: `Could not write ${outPath}: ${error instanceof Error ? error.message : String(error)}`
		};
	}
	return { ok: true, outName, category: options.category, merged, counts: target.counts() };
}

export default function (pi: ExtensionAPI) {
	let state: RalphState | undefined;
	// Never persist an authorization to start later. Consume once at this run's settle.
	let confirmedGoal: ConfirmedGoal | undefined;
	// Unconfirmed text belongs to this conversation, not the backlog or an authorization.
	let goalDraft: GoalDraft | undefined;
	const pausedForDraft = () => !!(goalDraft && state?.enabled && state.mode === 'auto' && state.paused && state.draftPaused);
	const displayGoalDraft = (ctx: ExtensionContext, draft?: GoalDraft) => {
		goalDraft = draft;
		if (draft) ctx.ui.setWidget(DRAFT_TYPE, (_tui, theme) => createDraftPreview(draft.body, theme));
		else ctx.ui.setWidget(DRAFT_TYPE, undefined);
	};
	const setGoalDraft = (ctx: ExtensionContext, body?: string, returnedToChat = false) => {
		const draft = body ? { body, returnedToChat } : undefined;
		// A clear marker prevents recovery of older drafts after discard or save.
		pi.appendEntry(DRAFT_TYPE, draft ?? null);
		displayGoalDraft(ctx, draft);
	};
	const draftMessage = () => {
		if (!goalDraft) throw new Error('No current goal draft.');
		const guidance = goalDraft.returnedToChat
			? 'The user returned to chat. Refine using draft; do not reopen review until asked. The user can also run /ralph draft.'
			: 'If the user requested drafting only, stay in chat. Otherwise ask only unresolved questions. When the goal is clear, call ralph_goal with {"action":"propose"} alone now, without another permission question. Pass body only for revisions. Review starts no loop until the user confirms.';
		return `Goal draft (not started). ${pausedForDraft() ? 'Auto work is paused. Do not continue the backlog. ' : ''}${guidance}\n\n${goalDraft.body}`;
	};
	let config = defaultConfig();
	const baseWorkers = workerSettings();
	let workers = baseWorkers;
	let configStore: RalphConfigStore = {};
	let configOverrides: ScopedConfigStore = {};
	let workerModelStore: ScopedConfigStore = {};
	let sessionConfig: SettingOverrides = {};
	let legacyProjectConfig: unknown;
	let legacyBase = defaultConfig();
	let configBranch: string | undefined;
	let dndOverride: boolean | undefined;
	const effectiveDndMode = () => overrideValue(sessionConfig, 'dndMode') !== undefined ? config.dndMode : dndOverride ?? config.dndMode;
	let autoOverride: AutoMode | undefined;
	const autoModeEnabled = () => (overrideValue(sessionConfig, 'autoMode') !== undefined ? config.autoMode : autoOverride ?? config.autoMode) === 'on';
	const persistAutoOverride = (mode: AutoMode) => {
		delete sessionConfig.autoMode;
		autoOverride = mode;
		pi.appendEntry(AUTO_OVERRIDE_TYPE, mode);
	};
	let configWrite = Promise.resolve();
	const legacyValues = (ctx: ExtensionContext, branch: string | undefined) => {
		const rawDirectory = directoryConfigFor(configStore, ctx.cwd, branch);
		const directory = normalizeConfig(rawDirectory) ? rawDirectory : legacyProjectConfig;
		const models = workerProfilesFor(ctx, workerModelStore, branch);
		const modelValues = (profile?: WorkerModels) => profile
			? Object.fromEntries(Object.entries(workerValues({ ...baseWorkers, models: profile })).filter(([key]) => isWorkerModelSetting(key))) : {};
		return {
			directory: { ...legacyLoopValues(directory), ...modelValues(models.directory) },
			global: { ...legacyLoopValues(configStore.defaults), ...modelValues(models.defaults) }
		};
	};
	const overrideProfile = (store: ScopedConfigStore, ctx: ExtensionContext, branch: string | undefined, scope: 'directory' | 'global') =>
		storedOverrides(scope === 'global' ? store.defaults : store.dirs?.[ctx.cwd]?.[settingsBranchKey(branch)]);
	const profileStack = (ctx: ExtensionContext, branch: string | undefined = configBranch) => {
		const legacy = legacyValues(ctx, branch);
		return {
			builtIn: { ...loopValues(legacyBase), [thresholdPrefix + DEFAULT_MODEL_CONFIG_KEY]: contextThresholdLabel(legacyBase.contextThresholds[DEFAULT_MODEL_CONFIG_KEY] ?? DEFAULT_CONTEXT_THRESHOLD), ...workerValues(baseWorkers) },
			global: layer(legacy.global, overrideProfile(configOverrides, ctx, branch, 'global')),
			directory: layer(legacy.directory, overrideProfile(configOverrides, ctx, branch, 'directory')),
			session: {
				...(dndOverride === undefined ? {} : { dndMode: configToggle(dndOverride) }),
				...(autoOverride === undefined ? {} : { autoMode: autoOverride }),
				...sessionConfig
			}
		};
	};
	const validValue = (key: string, value: string) => {
		if (!isWorkerSetting(key)) return !!applyLoopValue(legacyBase, key, value);
		try { applyWorkerValue(baseWorkers, key, value); return true; }
		catch { return false; }
	};
	const resolvedValue = (profiles: ReturnType<typeof profileStack>, key: string) =>
		resolveSetting(profiles, key, value => validValue(key, value), key.startsWith(thresholdPrefix) ? thresholdPrefix + DEFAULT_MODEL_CONFIG_KEY : key);
	const resolvedWorkers = (profiles: ReturnType<typeof profileStack>) => {
		let next = baseWorkers;
		for (const key of Object.keys(workerValues(baseWorkers))) {
			const found = resolvedValue(profiles, key);
			if (found) next = applyWorkerValue(next, key, found.value);
		}
		return next;
	};
	const resolvedLoop = (profiles: ReturnType<typeof profileStack>) => {
		let next = legacyBase;
		const keys = new Set(Object.values(profiles).flatMap(Object.keys));
		for (const key of keys) {
			if (isWorkerSetting(key)) continue;
			const found = resolvedValue(profiles, key);
			if (found) next = applyLoopValue(next, key, found.value) ?? next;
		}
		return next;
	};
	// Cached from the TODO file at each refresh point (start, settle, cycle) so
	// the status widget can show the current task number without reading the file
	// on every streamed message update.
	let taskCount: ReturnType<typeof countTodoTasks> | undefined;
	// The selected task is distinct from the completion-based progress count.
	let activeTaskLabel: string | undefined;
	// Cached from the TODO file at each refresh point (start, settle, cycle) so
	// the status widget can show the current goal state without reading the file
	// on every streamed message update.
	let goalState: GoalStatus | undefined;
	// Display-only: set when a fresh iteration prompt is sent and cleared when the
	// new turn starts streaming or settles, so the status bar visibly stays in the
	// "starting" phase instead of flipping back to "on" within milliseconds.
	let freshIterationPending = false;
	let deferredFreshIteration: ((note?: string) => void) | undefined;
	// Set when a turn begins already over budget (e.g. right after a cycle whose
	// reported usage has not caught up yet); suppresses the mid-turn checkpoint
	// steer for that turn so a cycle cannot immediately re-trigger itself.
	let turnStartedOverBudget = false;
	// Set when a cycle was queued with its recording prompt deferred (record:
	// false — an over-budget settle while blocked/aborted/paused, where a
	// followUp prompt would leak into a decision discussion or be suppressed
	// by the abort). Cleared when the prompt is submitted for delivery
	// (sendRecordingPrompt, or the resume input handler's transform).
	let recordingDeferred = false;
	// Stop reason of the last assistant message of the current run; distinguishes
	// a recording turn that finished from one the user aborted (Escape) — an
	// aborted recording turn must not count as recorded progress.
	let lastAssistantStopReason: string | undefined;
	// Whether the current run made at least one non-ralph tool call — i.e. did
	// actual work. The ralph tools manage the loop, not the job: a turn that
	// only listed or checkpointed the backlog made no progress on the goal.
	// A clean stop with open tasks but no work is a stall (stuck or confused
	// model), not a never-completing task, so the iteration-ended cycle must
	// not fire for it (session 01a0c340: 20+ empty iterations cycled forever).
	let runSawWorkToolCall = false;
	// Count actual non-ralph calls, including failed script attempts, for
	// the recording watchdog and loop escape. The settle fallback compares
	// it with the count at detection time to tell a disputed detection
	// (continued work) from an ignored one (only talk or thinking).
	let runWorkToolCallCount = 0;
	// Human input can make a model answer and stop instead of resuming work
	// (session 01a1cb75). Give that stop one same-context continuation, not an
	// iteration-ended cycle or a no-work stall. Keep this across agent_start:
	// queued follow-ups can start another low-level run before the final settle.
	let humanInputSinceSettle = false;
	// The ralph-provided compaction pending for the in-flight cycle:
	// consumed by the session_before_compact handler when pi's compact() runs.
	let pendingRalphCompaction: { summary: string; anchorId?: string } | undefined;
	// Once per loop: whether the keepRecentTokens gate notification was shown
	// (a cycle compaction refused because the iteration is too small).
	let compactionGateNotified = false;
	// Auto mode: once the auto loop is stopped in this session, the automatic
	// context-budget intercept must not re-arm it (an explicit stop wins). An
	// explicit ralph_todo add/update/complete still re-arms the loop: the new
	// request supersedes the stop.
	let autoInterceptSuspended = false;
	// In-flight auto-arm setup; the promise cache keeps a burst of streaming
	// updates from arming two loops (two session categories).
	let autoArmInFlight: Promise<RalphState | undefined> | undefined;
	// The most recent extension context (captured at agent_start): the
	// loop-police detection event carries no ctx, but arming the auto loop on
	// a loop-escape detection needs one (session manager, UI, cwd).
	let lastCtx: ExtensionContext | undefined;
	// Set when the cycle instruction was steered into a running turn: a
	// looping model sometimes ignores it, so a renewed detection enforces the
	// escape (abort + cycle) and the next settle queues the escape cycle as a
	// fallback — the context cut must not depend on the stuck model's
	// cooperation. The settle fallback yields to a disputed detection: work
	// tool calls after the detection mean the model was making progress, and
	// the dispute is accepted instead of the forced cut. Cleared when any
	// cycle is queued, when the loop stops, and at the settle that consumes it.
	let loopEscapePending = false;
	// Work tool calls made when the loop-escape intercept was armed: if more
	// have been made by the settle, the model disputed the detection with
	// progress — the settle accepts the dispute instead of forcing the cut
	// (a renewed detection still enforces the escape). Cleared with
	// loopEscapePending.
	let workToolCallsAtEscape = 0;
	// Set when the extension itself aborts the run to enforce a loop escape:
	// the settle must not treat that abort as a user Escape (which would pause
	// the loop) — the escape cycle is already queued and its recording turn
	// follows. Cleared at the next agent_start (the recording turn).
	let selfEscapeAbort = false;
	// Set when loop-police aborts the run itself (stream-loop truncation):
	// the settle must not treat that abort as a user Escape either — instead
	// it starts the recovery turn (loop-police's own triggerTurn message was
	// steered into the dying run and never delivered: pi ends the run on an
	// aborted stop without draining the steering queue, and the abort
	// suppresses agent.continue()). The loopEscapePending fallback (or the
	// model's own ralph_cycle) handles the escape from there. Consumed at the
	// settle, cleared at agent_start.
	let loopPoliceAbort = false;
	// The loop-police stream event that aborted the current run (thinking_loop,
	// semantic_loop, output_loop, output_semantic_loop): the settle's recovery
	// turn renders the right prompt from it. Cleared with loopPoliceAbort.
	let loopPoliceEvent: string | undefined;
	// Pi drains steers after the entire tool batch and follow-ups only after
	// work stops. Neither queueing nor agent_start proves the model has seen
	// an instruction. Advance each phase on its own message_end instead.
	type FinishUp =
		| { phase: 'recording' | 'reminder'; id: string }
		| { phase: 'resume' } // ordinary input transformed into the recording turn
		| { phase: 'counting'; calls: number; limit: number }
		| { phase: 'reminded' };
	let finishUp: FinishUp | undefined;

	// sendUserMessage goes into Pi's editable type-ahead buffer. Custom
	// instructions still reach the model as user-role messages, but Escape
	// and dequeue cannot restore them alongside the user's draft.
	const sendInstruction = (content: string, deliverAs: 'steer' | 'followUp', customType = INSTRUCTION_TYPE, details?: string) => {
		pi.sendMessage({ customType, content, display: true, details }, { triggerTurn: true, deliverAs });
	};
	// Set when the extension itself aborts the run to enforce the finish-up:
	// the settle must not treat that abort as a user Escape (which would pause
	// the loop) — it delivers the recording prompt as a fresh run instead.
	// Consumed at the settle, cleared at agent_start.
	let finishUpAbort = false;

	/** Refresh the cached task counter and goal state from a backlog. */
	const refreshCounts = (backlog: Backlog, category?: string, goal = state?.mode === 'goal', todoPath = state?.todoPath) => {
		taskCount = countTodoTasks(backlog, category, goal);
		goalState = goalStatus(backlog);
		const active = state?.enabled && state.todoPath === todoPath ? activeTask(state, backlog) : undefined;
		const number = active ? backlog.taskNumbers(category).get(active.id) : undefined;
		activeTaskLabel = active ? `#${number ?? active.id} ${active.title}` : undefined;
		return taskCount;
	};
	/** The status counter's scope: the auto loop works through every list, the other loops are scoped to their category. */
	const countCategory = (s?: RalphState) => (s && s.mode === 'auto' ? undefined : s?.category);

	const saveScopedConfig = (ctx: ExtensionContext, label: string, update: (store: RalphConfigStore) => void, saved?: string) => {
		const path = globalConfigPath();
		// Models and Loop share one read/modify/write queue, but not profiles.
		configWrite = configWrite.then(async () => {
			const store = await readConfigStore(path) ?? {};
			update(store);
			await mkdir(dirname(path), { recursive: true });
			await writeFile(path, `${JSON.stringify(store, null, '\t')}\n`, 'utf8');
			if (saved) ctx.ui.notify(saved, 'info');
		}).catch((error) => {
			const message = error instanceof Error ? error.message : String(error);
			ctx.ui.notify(`${label} could not be saved to ${path}: ${message}`, 'error');
		});
	};

	const saveOverrides = (ctx: ExtensionContext, branch: string | undefined, scope: ConfigScope,
		changes: Record<string, string | undefined>, saved?: string) => {
		if (scope === 'session') {
			for (const [key, value] of Object.entries(changes)) sessionConfig = changeOverride(sessionConfig, key, value, false);
			if (saved) ctx.ui.notify(saved, 'info');
			return;
		}
		const legacy = legacyValues(ctx, branch)[scope];
		const patch = (store: ScopedConfigStore) => {
			let profile = overrideProfile(store, ctx, branch, scope);
			for (const [key, value] of Object.entries(changes)) profile = changeOverride(profile, key, value, Object.hasOwn(legacy, key));
			if (scope === 'global') store.defaults = profile;
			else setDirectoryConfig(store, ctx.cwd, settingsBranchKey(branch), profile);
		};
		patch(configOverrides);
		saveScopedConfig(ctx, 'Ralph configuration', store => {
			const overrides = store.overrides === undefined ? {} : parseScopedConfig(store.overrides);
			if (!overrides) throw Error('unrecognized overrides format');
			patch(overrides);
			store.overrides = overrides;
		}, saved);
	};

	let workerStatusCtx: ExtensionContext | undefined;
	let standaloneLaunches = 0;
	const workerPane = new WorkerPane();
	const transcriptPanes = new WorkerTranscriptPanes();
	let workerSkills: Skill[] = [];
	const workerTool = createWorkerTool(pi, {
		skills: () => workerSkills,
		state: () => state,
		settings: () => workers,
		threshold: model => config.contextThresholds[model] ?? config.contextThresholds[DEFAULT_MODEL_CONFIG_KEY] ?? DEFAULT_CONTEXT_THRESHOLD,
		beforeLaunch: ctx => { refreshConfigBranch(ctx); },
		activityChanged: () => { if (workerStatusCtx) updateStatus(workerStatusCtx); },
		openTranscript: (id, role) => transcriptPanes.start(id, role),
		standaloneLaunches: () => standaloneLaunches,
		charge: (workerLaunches, autoReadKey) => {
			if (state && workerMode(state) === 'work') {
				persistState({ ...state, workerLaunches,
					...(autoReadKey ? { autoReadKeys: [...(state.autoReadKeys ?? []), autoReadKey] } : {}) });
				return;
			}
			// Don't arm auto, append loop state or unblock a decision for a chat launch.
			if (workerLaunches.standalone !== standaloneLaunches + 1) throw Error('Worker scope changed');
			standaloneLaunches = workerLaunches.standalone;
			pi.appendEntry(STANDALONE_LAUNCHES_TYPE, standaloneLaunches);
		}
	});

	const requireWorkersSettled = () => {
		if (workerTool.busy()) throw Error('Review outstanding worker results and decide paused workers before completing or cycling.');
	};

	const persistState = (next: RalphState) => {
		if (workerMode(next) !== workerMode(state) || next.iteration !== state?.iteration || next.todoPath !== state?.todoPath ||
			next.blockedItem !== state?.blockedItem || next.paused !== state?.paused) workerTool.cancel();
		state = next;
		workerTool.revalidatePaused();
		pi.appendEntry(STATE_TYPE, next);
	};

	// Keep ralph_goal available for drafting before /ralph start.
	// Activation is purely additive (defer_loading-friendly);
	// deactivation only happens on session start with no active loop — once
	// in context, the tools stay in context for the rest of the session
	// (loop stop does not remove them, which would break the cached prefix).
	// All active loops expose the same tool set. Goal mutations are gated by mode.
	// With auto mode "on", the auto tool set is pre-activated at session start —
	// and the moment auto mode is switched on mid-session (/ralph auto or /ralph config): the
	// tool definitions are part of every request (vLLM inlines them into the
	// rendered prompt), so adding the tool when the loop arms at the context
	// budget would invalidate the prefix cache at the largest context of the
	// session. Note the switch-time activation is a command-handler change, not
	// a tool-execution change: pi's deferred tool loading (Anthropic
	// defer_loading/tool_reference, OpenAI tool_search_call) only applies to
	// additive changes recorded on a tool result, so the switch pays one cold
	// prefix re-send on every provider — at a small context, not the budget's.
	// The tool is safe to have active without an armed loop —
	// add/update/complete on the session backlog arm the auto loop when auto
	// mode is on (otherwise they require an active one), next/list read the
	// backlogs unscoped.
	const syncToolActivation = (sessionStart = false) => {
		if (workers.enabled) workerTool.register();
		const active = pi.getActiveTools();
		const names = state?.enabled || autoModeEnabled() ? [...RALPH_TOOL_NAMES] : ['ralph_goal'];
		if (workers.enabled) names.push(DELEGATE);
		const next = active.filter((name) => name === DELEGATE ? workers.enabled : !sessionStart || !RALPH_TOOL_NAMES.includes(name) || names.includes(name));
		for (const name of names) if (!next.includes(name)) next.push(name);
		if (next.length !== active.length || next.some((name, index) => name !== active[index])) pi.setActiveTools(next);
	};

	// The last task can finish before the fresh review iteration begins.
	// Use live counts as well as the baseline: review may uncover more work.
	const goalReviewStatus = () => {
		if (state?.mode !== 'goal' || goalState !== 'open' || !taskCount?.done) return;
		return baselineGoalPhase(state) === 're-evaluation' ? 'reviewing goal' : 'goal review pending';
	};

	const loopStatusWord = () => {
		if (state?.blocked) return 'waiting';
		if (state?.paused) return 'paused';
		if (state?.cycleCheckpointing) {
			if (state.cycleReason === 'completed-task' || state.cycleReason === 'plan-updated') return 'recording';
			return tasklessGoal(state, taskCount?.total ?? 0) ? 'checkpointing' : 'finishing';
		}
		if (state?.stopRequested) return 'stopping';
		if (state?.cycleQueued) return 'starting';
		const review = goalReviewStatus();
		if (freshIterationPending && !review) return 'starting';
		const activity = review ?? 'on';
		return state?.rolloverRequested ? `${activity} (rollover: next cycle)` : activity;
	};

	const updateStatus = (ctx: ExtensionContext) => {
		const dndMode = state?.enabled ? state.dndMode : effectiveDndMode();
		const mode = loopStatusWord();
		// The label reflects the active loop's mode; a stopped goal loop keeps
		// its marker only while auto mode is off — with auto mode "on" the
		// setting shows in the state word instead (the stale marker would hide
		// it).
		const label = state?.enabled
			? state.mode === 'goal'
				? 'Ralph (goal)'
				: state.mode === 'auto'
					? 'Ralph (auto)'
					: 'Ralph'
			: !autoModeEnabled() && state?.mode === 'goal'
				? 'Ralph (goal)'
				: 'Ralph';
		// Idle state word: the auto mode setting itself: "auto" is armed (the
		// loop arms itself at the context budget), not off — and distinct from
		// "on", which means a loop is actually running.
		const idleState = label === 'Ralph' && autoModeEnabled() ? (goalDraft ? 'auto paused for draft' : 'auto') : 'off';
		// Non-default modifiers, compact: (dnd) and/or (compaction).
		const modifiers = [dndMode ? 'dnd' : undefined, config.compactionMode ? 'compaction' : undefined]
			.filter((part): part is string => part !== undefined)
			.join(', ');
		const modifierSuffix = modifiers ? ` (${modifiers})` : '';
		// The cycle policy: the active loop's resolved value, or the armed
		// auto loop's configured value when idle (the loop that will start).
		const cycle = state?.enabled ? state.cycleOn : autoModeEnabled() ? config.cycleOn.auto : undefined;
		const cycleSuffix = cycle ? ` · cycle: ${cycle}` : '';
		// Session-rollover lineage: this session's loop was handed off from an
		// older session (the fresh iteration's prompt carries the full id and
		// transcript path; /ralph status does too). The marker stays after a
		// stop — the session is still the continuation.
		const contSuffix = state?.continuedFrom ? ` · ↩ ${state.continuedFrom.sessionId.slice(0, 8)}` : '';
		const usage = contextUsageFraction(ctx);
		const context = formatContextUsage(usage, state?.enabled ? state.contextThreshold : contextThresholdFor(config, ctx));
		const workerMode = !workers.enabled ? 'off' : `${workers.parallel ? 'parallel' : 'serial'}${workers.directEdits ? '+direct' : ''}`;
		const workerCount = `${workerTool.active()}${workers.enabled ? `/${workers.parallel ? workers.maxAgents : 1}` : ''}`;
		const status = !state?.enabled
			? `${label}: ${idleState}${modifierSuffix}${contSuffix}${cycleSuffix}`
			: `${label}: ${mode}${modifierSuffix}${contSuffix}${cycleSuffix} · iteration ${state.iteration}/${state.maxIterations}${state.category ? ` · category: ${state.category}` : ''}${taskCount ? ` · task: ${taskCount.current}/${taskCount.total}${taskCount.done ? ' (done)' : ''} (iteration ${state.taskIteration})` : ''}${activeTaskLabel ? ` · active: ${activeTaskLabel}` : ''}${state.mode === 'goal' && goalState ? ` · goal: ${goalState}` : ''}${progressStatus(state)}`;

		ctx.ui.setWidget('ralph-decision', state?.enabled && state.blocked ? decisionWidgetLines(state.mode === 'goal' && goalState === 'claimed') : undefined);
		// Persistent reminder with the explicit options while paused; the status
		// bar alone does not say how to resume or stop.
		ctx.ui.setWidget(
			'ralph-paused',
			state?.enabled && state.paused
				? [pausedForDraft()
					? 'Auto paused for goal draft — refine in chat · /ralph draft to review · /ralph resume to continue auto'
					: 'Ralph loop is paused — /ralph resume or type a message to continue · /ralph stop to stop']
				: undefined
		);
		ctx.ui.setStatus('ralph-loop', undefined);
		// Keep this in the persistent editor header area rather than Pi's startup
		// header, which is only visible at the top of the transcript.
		ctx.ui.setWidget(
			'ralph-loop-status',
			(_tui, theme) => ({
				invalidate() {},
				render(width: number): string[] {
					const cells = Math.max(3, Math.min(10, width - visibleWidth(context) - 10));
					const meter = contextMeter(usage, theme, cells);
					// The meter resets the foreground, so explicitly restore the status color.
					const line = `${status} · context: ${meter} ${theme.fg('dim', context)} · workers: ${workerMode} (${workerCount})`;
					return wrapStatusSegments(line, width).map((part) => rightAlign(theme.fg('dim', part), width));
				}
			}),
			{ placement: 'aboveEditor' }
		);
		ctx.ui.setHeader(undefined);
	};

	/**
	 * Write a mutated backlog to disk and refresh the cached status-line state
	 * (task count, goal state) so the footer reflects the mutation immediately
	 * instead of waiting for the next settle. Every backlog write path that can
	 * change tasks must go through here.
	 */
	const commitBacklog = async (todoPath: string, backlog: Backlog, ctx: ExtensionContext, category?: string) => {
		try {
			backlog.save(todoPath);
		} catch (error) {
			throw new Error(`could not write ${todoPath}: ${error instanceof Error ? error.message : String(error)}`);
		}
		workerTool.revalidatePaused();
		refreshCounts(backlog, category, state?.mode === 'goal', todoPath);
		if (goalDraft && blocksGoalDraft(goalState) && todoPath === autoTodoPath(ctx)) setGoalDraft(ctx);
		updateStatus(ctx);
	};

	const pauseLoop = (ctx: ExtensionContext, message: string, reason?: 'draft') => {
		if (!state?.enabled) return;
		freshIterationPending = false;
		persistState({ ...state, paused: true, draftPaused: reason === 'draft' });
		updateStatus(ctx);
		ctx.ui.notify(message, 'info');
	};

	const stopLoop = (ctx: ExtensionContext, message: string) => {
		if (!state) return;
		taskCount = undefined;
		goalState = undefined;
		activeTaskLabel = undefined;
		freshIterationPending = false;
		loopEscapePending = false;
		deferredFreshIteration = undefined;
		// The loop is over: a deferred (record: false) finish-up prompt never
		// runs now, and the deferral must not leak into a later loop's
		// ralph_resolve_decision steer.
		recordingDeferred = false;
		// The finish-up watchdog belongs to the loop that ran: its
		// allowance must not arm a later loop's first recording turn.
		finishUp = undefined;
		finishUpAbort = false;
		// A force stop can land while a cycle compaction is in flight; the
		// pending ralph summary must not hijack a later, unrelated compaction
		// (e.g. the user's own /compact).
		pendingRalphCompaction = undefined;
		// An explicit stop of the auto loop wins over auto mode for the rest
		// of the session: the automatic context-budget intercept must not
		// re-arm the loop (an explicit ralph_todo add/complete may still do).
		if (state.mode === 'auto') autoInterceptSuspended = true;
		persistState({
			...state,
			enabled: false,
			paused: false,
			cycleQueued: false,
			cycleReason: undefined,
			cycleCheckpointing: false,
			cycleNote: undefined,
			reloadRequested: undefined,
			stopRequested: false,
			blocked: false,
			blockedItem: undefined
		});
		// Note: no syncToolActivation here — the tools stay in context after a
		// stop (removing them would invalidate the cached prompt prefix).
		updateStatus(ctx);
		ctx.ui.notify(message, 'info');
	};

	const blockLoop = (ctx: ExtensionContext, question: string, goalReview = false) => {
		if (!state?.enabled) return;
		persistState({
			...state,
			cycleQueued: false,
			cycleReason: undefined,
			cycleCheckpointing: false,
			cycleNote: undefined,
			// A dropped cycle must not leave a stale reload flag that a later,
			// unrelated cycle would pick up.
			reloadRequested: undefined,
			blocked: true,
			blockedItem: question
		});
		updateStatus(ctx);
		ctx.ui.notify(goalReview
			? 'Ralph is paused — use /ralph approve to accept the goal, or reply with what still needs work.'
			: 'Ralph is paused — reply below and we’ll decide it together.', 'info');
	};

	const awaitGoalReview = (ctx: ExtensionContext, evidence?: string) => {
		blockLoop(ctx, `Approve completion of the goal?${evidence ? `\nEvidence: ${evidence}` : ''}`, true);
	};

	pi.registerTool({
		name: 'ralph_request_decision',
		label: 'Request Ralph decision',
		description: 'Pause the active Ralph loop with one precise decision question and evidence/options. Do Not Disturb rejects new requests without pausing; investigate, choose an authorized path, and keep working on the current task.',
		parameters: Type.Object({
			question: Type.String({ description: 'The decision the user must make.' }),
			context: Type.Optional(Type.String({ description: 'Evidence, constraints, and options.' }))
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			if (!state?.enabled) throw new Error('Ralph is not active.');
			if (state.dndMode) {
				return {
					content: [{
						type: 'text',
						text: 'Do Not Disturb: decision request rejected. No question was sent and Ralph’s pause state is unchanged. Do not retry or ask in chat. Figure it out yourself: use the available evidence, choose a reasonable authorized approach, and verify it. Try another way to meet the same goal before treating the task as blocked.'
					}],
					details: { rejected: true }
				};
			}
			const question = params.question.trim();
			if (!question) throw new Error('A decision question is required.');
			const detail = params.context?.trim();
			if (state.mode === 'goal' && goalState === 'claimed') {
				throw new Error('The claimed goal is already awaiting user review. Only the user can run /ralph approve.');
			}
			const pendingDecision = detail ? `${question}\nEvidence/options: ${detail}` : question;
			blockLoop(ctx, pendingDecision);
			return {
				content: [{ type: 'text', text: formatDecisionMessage(question, detail) }],
				details: { question, context: detail },
				terminate: true
			};
		},
		renderResult(result, options) {
			if (options.isPartial) {
				return new Markdown('> Ralph is preparing the decision request…', 0, 0, getMarkdownTheme());
			}

			const details = result.details as { question?: unknown; context?: unknown; rejected?: boolean } | undefined;
			if (details?.rejected) {
				const message = result.content[0];
				if (message?.type === 'text') return new Markdown(message.text, 0, 0, getMarkdownTheme());
			}
			const question = typeof details?.question === 'string' ? details.question : 'Please review the pending question.';
			const context = typeof details?.context === 'string' ? details.context : undefined;
			return new Markdown(formatDecisionMessage(question, context), 0, 0, getMarkdownTheme());
		}
	});

	pi.registerTool({
		name: 'ralph_resolve_decision',
		label: 'Resolve Ralph decision',
		description: 'Resume the blocked Ralph loop after the user decision is clear.',
		parameters: Type.Object({
			resolution: Type.String({ description: 'The agreed decision.' })
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			if (!state?.enabled) throw new Error('Ralph is not active.');
			if (!state.blocked) throw new Error('Ralph has no pending decision to resolve.');
			if (state.mode === 'goal' && goalState === 'claimed') {
				throw new Error('Goal review cannot be resolved here. Only the user can run /ralph approve; use ralph_goal withdraw if changes are needed.');
			}
			const resolution = params.resolution.trim();
			if (!resolution) throw new Error('resolution is required.');
			persistState({ ...state, blocked: false, blockedItem: undefined });
			updateStatus(ctx);
			// A context-limit cycle was queued while blocked (an over-budget
			// settle deferred its recording prompt): steer the recording into
			// the now-unblocked running turn, like the mid-turn budget
			// intercept, so the model records the checkpoint and stops instead
			// of continuing the previously blocked work over budget.
			if (recordingDeferred) sendRecordingPrompt(ctx, { midTurn: true });
			ctx.ui.notify('Ralph decision resolved; continuing.', 'info');
			return {
				content: [
					{
						type: 'text',
						text: `Decision resolved: ${resolution}\nRalph is unblocked. Continue the previously blocked work now.`
					}
				],
				details: {}
			};
		}
	});

	// Force the cycle boundary now: a progress-recording turn runs next
	// (finish-up: commit finished work, record the remaining work), then the
	// context is cut and a fresh iteration continues from the backlog. Two
	// model-driven uses: (1) after changing extension/runtime code — with
	// reload: true the extensions reload at the boundary, AFTER the context
	// cut, so the reload never re-sends the finished iteration's long context
	// and the fresh iteration runs on the new code; (2) an escape hatch when
	// the model notices it is looping (repeating the same failing approach):
	// the recording turn forces an honest checkpoint of what was tried, and
	// the fresh context starts without the stuck pattern.
	pi.registerTool({
		name: CYCLE_TOOL_NAME,
		label: 'Cycle Ralph iteration',
		description:
			'Force a fresh context for a handoff, repeated failure or runtime reload (reload: true). Give the reason and next step. Costs one recording turn and one iteration. Stop after calling. Can arm auto mode if enabled.',
		parameters: Type.Object({
			note: Type.String({
				description:
					'Why the fresh iteration is requested (e.g. the stuck pattern being broken, the runtime change being applied, or the new extension to verify). Recorded in the checkpoint and shown to the fresh iteration.'
			}),
			reload: Type.Optional(
				Type.Boolean({
					description:
						'Reload extensions, skills, prompts, and themes at the cycle boundary (after the context cut, before the fresh iteration starts). Use after changing or adding extension code — new tools and commands are available in the fresh iteration.'
				})
			)
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const note = params.note.trim();
			if (!note) throw new Error('A cycle note is required: why the fresh iteration is requested.');
			const reload = params.reload === true;
			if (!state?.enabled && goalDraft) throw new Error('Review or discard the goal draft before starting an auto cycle.');
			if (!state?.enabled) {
				// No active loop: fail — except the auto-mode case. Auto mode "on"
				// with open tasks in the session backlog arms the auto loop first,
				// the same explicit-action-supersedes-stop semantics as a
				// ralph_todo mutation (an explicit /ralph stop only suspends the
				// automatic context-budget intercept).
				if (!autoModeEnabled()) {
					throw new Error('No active Ralph loop — start one with /ralph start.');
				}
				// No open-task requirement: the cycle note carries the reason
				// the fresh iteration should move on (e.g. verifying a new
				// extension), and the recording turn can record tasks for it.
				// A corrupt or non-ralph backlog is surfaced by arming (it fails
				// on one anyway).
				const armed = await armAutoLoop(ctx);
				if (!armed) throw new Error('Could not arm the Ralph auto loop.');
			}
			if (!state) throw new Error('No active Ralph loop — start one with /ralph start.');
			if (state.cycleQueued) throw new Error('A cycle is already pending. Stop working now — do not call ralph_cycle again; the progress-recording turn follows when this turn ends.');
			if (state.stopRequested) throw new Error('The loop is stopping after the current iteration; stop working instead of cycling.');
			if (state.paused || state.blocked) throw new Error('The Ralph loop is paused or waiting for the user. Do not start a fresh iteration.');
			const lastIteration = state.iteration + 1 > state.maxIterations;
			// The note and the reload flag ride on the state the cycle persists:
			// queueCycle spreads the current state into its cycle entry.
			persistState({ ...state, cycleNote: note, reloadRequested: reload });
			queueCycle(ctx, 'model-requested');
			updateStatus(ctx);
			ctx.ui.notify(`Ralph cycle requested: ${note}`, 'info');
			return {
				content: [
					{
						type: 'text',
						text: `Cycle queued${reload ? ' (extensions reload at the boundary, after the context cut)' : ''}. Stop working now; the progress-recording turn follows.${lastIteration ? ' This is the final iteration: the loop stops after the cycle.' : ''}`
					}
				],
				details: { note, reload }
			};
		}
	});

	// Per-backlog-file mutation queue. Sibling tool calls from one assistant
	// message execute concurrently, and each call parses its own in-memory
	// backlog: without serialization, two calls on the same file interleave
	// (lost tasks, torn renders). The queue serializes each call's full
	// load → mutate → write cycle per path, so every call loads the state the
	// previous call left behind.
	const backlogLocks = new Map<string, Promise<unknown>>();
	const withBacklogLock = <T>(path: string, fn: () => Promise<T>): Promise<T> => {
		const previous = backlogLocks.get(path) ?? Promise.resolve();
		const run = previous.then(fn, fn);
		backlogLocks.set(path, run.then(() => undefined, () => undefined));
		return run;
	};

	// Shared load discipline for the backlog tools (ralph_todo, ralph_goal):
	// open the target file as a ralph backlog (SQLite, or legacy ralph text,
	// which is migrated in place).
	const loadTargetBacklog = async (todoPath: string, toolName: string): Promise<Backlog> => {
		try {
			return Backlog.open(todoPath);
		} catch (error) {
			if (isMissingFileError(error)) {
				throw new Error(
					state?.enabled
						? `${todoPath} is missing; bootstrap it with ralph_todo action "init" or restore the file.`
						: `No Ralph backlog at ${todoPath}. Bootstrap it with ralph_todo action "init" or import a Markdown TODO with action "import".`
				);
			}
			if (error instanceof NotRalphBacklogError) {
				throw new Error(`${todoPath} is not a ralph-format backlog; ${toolName} only works with ralph-format backlogs.`);
			}
			throw new Error(`could not open ${todoPath}: ${error instanceof Error ? error.message : String(error)}`);
		}
	};

	// Read/update the SQLite-backed ralph backlog. The tool is the only writer
	// of the backlog file, so the file stays a valid ralph database. It
	// targets the session's ralph file
	// (<session-id>.db in the global agent directory) — the active loop's
	// backlog when a loop is running — so lists (categories) and entries can
	// be created from chat anytime.
	pi.registerTool({
		name: 'ralph_todo',
		label: 'Ralph backlog',
		description:
`Create, read, and update the Ralph backlog (ralph-format TODO file). Targets the active loop's backlog, else the session's ralph file (<session-id>.db in the global agent directory); a missing file is created with action "init" (empty) or "import" (from a Markdown TODO), and lists in the session backlog are created when missing. Tasks addressed by position number as shown by list/next. Actions: next (resume the active task, first open task, or a supplied task number), list (open tasks + counts), search (needs query; use instead of grepping the file), complete (include outcome and verification in note; kind: "reopen" reopens a task), checkpoint (loop only; save progress without ending work), add (one task; list created when missing), add-many (batch), new-list, update (title/body of an existing task; category moves it to another list), log, move, delete, import, init. add/update/complete start the auto loop first when auto mode is "on" and no loop is active yet. Never read or modify the backlog file by any other means (no file tools, no grep/cat/sed). Read ${REFERENCE_DOC} for per-action parameters and edge cases.`,
		parameters: Type.Object({
			action: Type.Union([
				Type.Literal('next'),
				Type.Literal('list'),
				Type.Literal('search'),
				Type.Literal('complete'),
				Type.Literal('checkpoint'),
				Type.Literal('add'),
				Type.Literal('add-many'),
				Type.Literal('new-list'),
				Type.Literal('update'),
				Type.Literal('log'),
				Type.Literal('move'),
				Type.Literal('delete'),
				Type.Literal('import'),
				Type.Literal('init')
			]),
			task: Type.Optional(
				Type.String({ description: 'Task number as shown by list/next (e.g. "3"); with list: that task\'s detail; with next: explicitly select that open task.' })
			),
			finding: Finding,
			note: Type.Optional(Type.String({ description: 'Checkpoint note, log entry, or completion summary (with complete).' })),
			title: Type.Optional(Type.String()),
			body: Type.Optional(Type.String()),
			tasks: Type.Optional(
				Type.Array(
					Type.Object({
						title: Type.String(),
						body: Type.Optional(Type.String()),
						category: Type.Optional(Type.String())
					}),
					{ description: 'Tasks for add-many (all-or-nothing).' }
				)
			),
			name: Type.Optional(Type.String()),
			category: Type.Optional(
				Type.String({
					description:
						'List (created when missing; with update: the list to move the task to; with delete: the list the task number is resolved in).'
				}
			)
			),
			query: Type.Optional(Type.String()),
			verbose: Type.Optional(Type.Boolean({ description: 'With list: include checkpoints and the 10 most recent completions.' })),
			date: Type.Optional(Type.String()),
			kind: Type.Optional(
				Type.Union([Type.Literal('done'), Type.Literal('reopen')], {
					description: 'With "complete": reopen re-opens a completed task (default done). With "log": marks the entry with a cross instead of a check.'
				})
			),
			direction: Type.Optional(Type.Union([Type.Literal('up'), Type.Literal('down')])),
			by: Type.Optional(Type.Integer({ minimum: 1 })),
			file: Type.Optional(Type.String()),
			force: Type.Optional(Type.Boolean()),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const sessionPath = autoTodoPath(ctx);
			// Import targets the session's ralph file, which may not exist yet, so
			// it runs before the target read below.
			if (params.action === 'import') {
				return withBacklogLock(sessionPath, async () => {
					if (!params.file) throw new Error('import requires the file path.');
					const outcome = await importMarkdownBacklog(ctx.cwd, params.file, sessionPath, {
						category: params.category,
						force: params.force
					});
					if (!outcome.ok) throw new Error(outcome.message);
					workerTool.revalidatePaused();
					const counts = outcome.counts;
					const categoryNote = ` in category "${outcome.category}"`;
					const text = outcome.merged
						? `Merged ${outcome.merged.tasks} tasks${outcome.merged.logEntries ? ` and ${outcome.merged.logEntries} log entries` : ''} from ${params.file} into ${outcome.outName}${categoryNote} (backlog now ${counts.open} open / ${counts.total} total).`
						: `Imported ${counts.total} tasks (${counts.open} open) from ${params.file} to ${outcome.outName}${categoryNote}.`;
					return {
						content: [{ type: 'text', text }],
						details: { action: 'import', file: params.file }
					};
				});
			}
			// Target: the active loop's backlog, else the session's ralph file.
			const todoPath = state?.enabled ? state.todoPath : sessionPath;
			// The first mutation of the session backlog enables the auto loop when
			// auto mode is "on" and no loop is active yet: the context-budget
			// intercept would arm the same loop later (at the budget), this moves
			// the arming up to the first recorded todo. An explicit /ralph stop
			// does not block this: the recorded todo is a new request that
			// supersedes the stop (the stop only suspends the automatic
			// context-budget intercept). An active loop still wins. The
			// armAutoLoop promise cache keeps concurrent sibling calls from arming
			// two loops.
			let armedNow = false;
			const armingAction =
				params.action === 'add' || params.action === 'add-many' || params.action === 'update' || params.action === 'complete';
			if (armingAction && !state?.enabled && todoPath === sessionPath && autoModeEnabled()) {
				requireWorkersSettled();
				const armed = await armAutoLoop(ctx);
				armedNow = armed !== undefined;
			}
			const isSession = todoPath === sessionPath;
			// Init bootstraps a missing backlog file, so it runs before the target read.
			if (params.action === 'init') {
				return withBacklogLock(todoPath, async () => {
					const status = await inspectInitTarget(todoPath);
					if (status.kind === 'exists') {
						if (status.ralph) {
							return {
								content: [{ type: 'text', text: `${todoPath} already exists as a ralph-format backlog; nothing to do.` }],
								details: { action: 'init', task: null }
							};
						}
						throw new Error(`${todoPath} exists but is not a ralph-format backlog; refusing to overwrite it.`);
					}
					try {
						Backlog.empty().save(todoPath);
						workerTool.revalidatePaused();
					} catch (error) {
						throw new Error(`could not write ${todoPath}: ${error instanceof Error ? error.message : String(error)}`);
					}
					return {
						content: [{ type: 'text', text: `Created empty Ralph backlog at ${todoPath}. Add tasks with action "add" and lists with action "new-list".` }],
						details: { action: 'init', task: null }
					};
				});
			}
			return withBacklogLock(todoPath, async () => {
				const backlog = await loadTargetBacklog(todoPath, 'ralph_todo');

				let mutated = false;
				let output: string;
				let preview: string[] | undefined;
				let finding: string | undefined;
				// Scope: the active loop's category when its backlog is the
				// target — except the auto loop, which works through all lists
				// (global numbering); the session backlog and idle reads are
				// unscoped.
				const scope =
					state?.enabled && state.todoPath === todoPath && state.mode !== 'auto'
						? state.category
						: undefined;
				const armedNote = armedNow ? ' The Ralph auto loop was started (iteration 1).' : '';
				switch (params.action) {
					case 'next': {
						const selected = state?.enabled && state.todoPath === todoPath ? activeTask(state, backlog) : undefined;
						const requested = params.task === undefined ? undefined : backlog.findTaskByNumber(params.task, scope);
						if (params.task !== undefined && !requested) {
							const known = [...backlog.taskNumbers(scope).values()].join(', ');
							throw new Error(`no task ${params.task} (tasks: ${known || 'none'})`);
						}
						if (requested?.done) throw new Error('Cannot select a completed task with next.');
						if (state?.enabled && state.cycleQueued && (!selected || requested)) {
							output = 'Handoff pending. Record progress and stop; do not start a new task.';
							break;
						}
						const task = requested ?? selected ?? backlog.listTasks(scope).find(t => !t.done && !(isSession && isReferenceTaskTitle(t.title)));
						if (task && state?.enabled && state.todoPath === todoPath && (!selected || selected.id !== task.id || selected.title !== task.title)) {
							persistState({ ...state, activeTaskId: task.id, activeTaskTitle: task.title });
							refreshCounts(backlog, scope);
							updateStatus(ctx);
						}
						output = task ? formatNextTask(backlog, task, scope) : nextTaskPreview(backlog, isSession, scope);
						break;
					}
					case 'list': {
						const listScope = params.category ?? scope;
						if (params.category !== undefined && !backlog.categories().includes(params.category)) {
							throw new Error(`no list named "${params.category}" (lists: ${backlog.categories().join(', ') || 'none'})`);
						}
						if (params.task !== undefined) {
							const task = backlog.findTaskByNumber(params.task, listScope);
							if (!task) {
								const known = [...backlog.taskNumbers(listScope).values()].join(', ');
								throw new Error(`no task ${params.task} (tasks: ${known || 'none'})`);
							}
							output = formatTaskDetail(backlog, task, listScope);
							break;
						}
						output = formatBacklog(backlog, listScope, { verbose: params.verbose === true });
						const counts = backlog.counts(listScope);
						preview = [`Ralph · ${counts.open} open · ${counts.completed} completed${listScope ? ' · ' + listScope : ''}`];
						const tasks = backlog.listTasks(listScope);
						const selected = state?.enabled && state.todoPath === todoPath ? activeTask(state, backlog) : undefined;
						let index = selected ? tasks.findIndex(t => t.id === selected.id) : -1;
						if (index < 0) index = tasks.findIndex(t => !t.done && !(isSession && isReferenceTaskTitle(t.title)));
						if (index >= 0) preview.push(`→ #${index + 1} ${tasks[index]!.title}`);
						break;
					}
					case 'search': {
						if (!params.query) throw new Error('search requires the query text.');
						const searchScope = params.category ?? scope;
						if (params.category !== undefined && !backlog.categories().includes(params.category)) {
							throw new Error(`no list named "${params.category}" (lists: ${backlog.categories().join(', ') || 'none'})`);
						}
						output = formatSearchResults(backlog, params.query, searchScope);
						break;
					}
					case 'complete': {
						if (!params.task) throw new Error('complete requires the task number.');
						if (params.kind === 'reopen') {
							// Reopen a completed task: flip it back to open (clears the
							// completion timestamp, keeps the checkpoint) and record the
							// log entry with the reopen marker.
							const openTask = backlog.findTaskByNumber(params.task, scope);
							if (!openTask) {
								const known = [...backlog.taskNumbers(scope).values()].join(', ');
								throw new Error(`no task ${params.task} (tasks: ${known || 'none'})`);
							}
							if (!openTask.done) {
								throw new Error(`task ${params.task} is already open; nothing to reopen.`);
							}
							backlog.setDone(params.task, false, scope);
							mutated = true;
							const openNumber = backlog.taskNumbers(scope).get(openTask.id) ?? openTask.id;
							let reopenRecorded = false;
							if (params.note) {
								const now = new Date();
								const date = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
								backlog.addLogEntry({ task: String(openNumber), date, note: params.note.trim(), kind: 'reopen' }, scope);
								reopenRecorded = true;
							}
							output = state?.enabled
								? `Reopened task ${openNumber} "${openTask.title}"${reopenRecorded ? ' and recorded the reopen log entry' : ''}. Continue with the next open task.`
								: `Reopened task ${openNumber} "${openTask.title}" in ${todoPath}${reopenRecorded ? ' and recorded the reopen log entry' : ''}.`;
							break;
						}
						if (state?.enabled && state.todoPath === todoPath && state.checkpointHandoff && !params.note?.trim()) {
							throw new Error('Provide a completion note with outcome and verification, or explain why verification is not applicable.');
						}
						requireWorkersSettled();
						const task = backlog.complete(params.task, scope);
						mutated = true;
						const number = backlog.taskNumbers(scope).get(task.id) ?? task.id;
						let recorded = false;
						if (params.note) {
							const now = new Date();
							const date = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
							backlog.addLogEntry({ task: String(number), date, note: params.note.trim() }, scope);
							recorded = true;
						}
						const log = recorded ? ' and recorded the completion log entry' : '';
						output = state?.enabled
							? `Marked task ${number} "${task.title}" done${log}. ${afterCompletion(state, openWorkTaskCount(backlog, scope) > 0)}${armedNote}`
							: `Marked task ${number} "${task.title}" done in ${todoPath}${log}.`;
						break;
					}
					case 'checkpoint': {
						if (!state?.enabled) throw new Error('checkpoint requires an active Ralph loop (start one with /ralph start).');
						if (!params.task || !params.note?.trim()) throw new Error('checkpoint requires the task number and a note.');
						const target = backlog.findTaskByNumber(params.task, scope);
						if (target?.done) throw new Error('Cannot checkpoint a completed task.');
						if (params.finding && target) finding = findingKey(String(target.id), params.finding.experiment, params.finding.result);
						if (state.cycleQueued && state.activeTaskId && (target?.id !== state.activeTaskId || !activeTask(state, backlog))) {
							throw new Error('The active task changed. Check the current task before checkpointing.');
						}
						const task = backlog.setCheckpoint(params.task, params.note.trim(), state.iteration, scope);
						mutated = true;
						const number = backlog.taskNumbers(scope).get(task.id) ?? task.id;
						const base =
							(state.mode === 'auto' || state.checkpointHandoff) && !state.cycleQueued
								? `Checkpoint recorded for task ${number} (iteration ${state.iteration}). Continue working.`
								: `Checkpoint recorded for task ${number} (iteration ${state.iteration}). Stop working now; a fresh iteration will continue from it.`;
						const cap = state.checkpointCapChars;
						output =
							cap > 0 && params.note.trim().length > cap
								? `${base}${checkpointOverCapNote(params.note.trim().length, cap)}`
								: base;
						break;
					}
					case 'add': {
						if (!params.title) throw new Error('add requires a title.');
						// Category rule: the session backlog auto-creates missing
						// lists and defaults to the loop's category (task/goal loop)
						// or the session category (no loop / auto loop). Legacy
						// project-backlog loops (restored state) still need an
						// existing list.
						let targetCategory = params.category?.trim();
						if (!targetCategory) {
							if (isSession) {
								targetCategory =
									state?.enabled && state.todoPath === todoPath && state.category
										? state.category
									: autoCategoryName(ctx.sessionManager.getSessionName());
							} else {
								throw new Error('add requires a category (an existing list); create it first with action "new-list"');
							}
						}
						if (!backlog.categories().includes(targetCategory)) {
							if (isSession) backlog.createList(targetCategory);
							else {
								throw new Error(`no list named "${targetCategory}" (lists: ${backlog.categories().join(', ') || 'none'}); create it first with action "new-list"`);
							}
						}
						const task = backlog.addTask({
							title: params.title,
							body: params.body,
							category: targetCategory
						});
						mutated = true;
						const number = backlog.taskNumbers(scope).get(task.id) ?? backlog.taskNumbers().get(task.id) ?? task.id;
						output = `Added task ${number} "${task.title}" in category "${targetCategory}".${armedNote}`;
						break;
					}
					case 'add-many': {
						const items = params.tasks;
						if (!Array.isArray(items) || items.length === 0) {
							throw new Error('add-many requires a non-empty "tasks" array.');
						}
						if (!params.category) {
							throw new Error('add-many requires a category (an existing list) for the batch; create it first with action "new-list"');
						}
						const batchCategory = params.category;
						// Validate the whole batch first so an invalid entry adds nothing.
						const missingLists = [
							...new Set(
								[batchCategory, ...items.map((item) => item.category)]
									.filter((category): category is string => category !== undefined && !backlog.categories().includes(category))
							)
						];
						if (!isSession && missingLists.length > 0) {
							throw new Error(
								`no list named ${missingLists.map((name) => `"${name}"`).join(', ')} (lists: ${backlog.categories().join(', ') || 'none'}); create it first with action "new-list"`
							);
						}
						for (const name of missingLists) backlog.createList(name);
						const added = items.map((item) =>
							backlog.addTask({ title: item.title, body: item.body, category: item.category ?? batchCategory })
						);
						mutated = true;
						const summary = added
							.map((task) => {
								const number = backlog.taskNumbers(task.category ?? scope).get(task.id) ?? task.id;
								return `${number} "${task.title}"${task.category ? ` [${task.category}]` : ''}`;
							})
							.join(', ');
						output = `Added ${added.length} task${added.length === 1 ? '' : 's'}: ${summary}.`;
						break;
					}
					case 'new-list': {
						if (!params.name) throw new Error('new-list requires a name.');
						backlog.createList(params.name);
						mutated = true;
						output = `Created list "${params.name.trim()}". It is empty; add one task with action "add" or a batch with action "add-many" and category "${params.name.trim()}".`;
						break;
					}
				case 'update': {
					if (!params.task) throw new Error('update requires the task number.');
					if (params.title === undefined && params.body === undefined && params.category === undefined) {
						throw new Error('update requires a title, body, and/or category.');
					}
					const changes: { title?: string; body?: string | null; category?: string | null } = {};
					if (params.title !== undefined) changes.title = params.title;
					if (params.body !== undefined) changes.body = params.body;
					let movedTo: string | undefined;
					if (params.category !== undefined) {
						// Move the task to another list: same list rule as "add"
						// (the session backlog auto-creates missing lists, other
						// backlogs need an existing one).
						const target = params.category.trim();
						if (!target) throw new Error('update requires a non-empty category to move the task to.');
						if (!backlog.categories().includes(target)) {
							if (isSession) backlog.createList(target);
							else {
								throw new Error(
									`no list named "${target}" (lists: ${backlog.categories().join(', ') || 'none'}); create it first with action "new-list"`
								);
							}
						}
						changes.category = target;
						movedTo = target;
					}
					const task = backlog.updateTask(params.task, changes, scope);
					mutated = true;
					const number = backlog.taskNumbers(scope).get(task.id) ?? backlog.taskNumbers().get(task.id) ?? task.id;
					output = `Updated task ${number} "${task.title}"${movedTo ? ` (moved to category "${movedTo}")` : ''}.${armedNote}`;
					break;
				}
				case 'delete': {
					if (!params.task) throw new Error('delete requires the task number.');
					// The number is resolved in the loop's scope, or in the list
					// given via category (same override as list/search).
					const deleteScope = params.category ?? scope;
					if (params.category !== undefined && !backlog.categories().includes(params.category)) {
						throw new Error(`no list named "${params.category}" (lists: ${backlog.categories().join(', ') || 'none'})`);
					}
					const task = backlog.findTaskByNumber(params.task, deleteScope);
					if (!task) {
						const known = [...backlog.taskNumbers(deleteScope).values()].join(', ');
						throw new Error(`no task ${params.task} (tasks: ${known || 'none'})`);
					}
					backlog.deleteTask(params.task, deleteScope);
					mutated = true;
					output = `Deleted task ${params.task} "${task.title}"${task.category ? ` in category "${task.category}"` : ''} (its completion log entries were removed with it).`;
					break;
				}
				case 'log': {
						if (!params.task) throw new Error('log requires the task number.');
						if (!params.note) throw new Error('log requires a note.');
						const entry = backlog.addLogEntry({ task: params.task, date: params.date, note: params.note, kind: params.kind }, scope);
						mutated = true;
						const number = backlog.taskNumbers(scope).get(entry.taskId) ?? String(entry.taskId);
						output = `Completion log entry recorded for task ${number}${entry.date ? ` dated ${entry.date}` : ''}.`;
						break;
					}
					case 'move': {
						if (!params.task) throw new Error('move requires the task number.');
						if (params.direction !== 'up' && params.direction !== 'down') {
							throw new Error('move requires direction "up" or "down".');
						}
						const steps = params.by ?? 1;
						const task = backlog.moveTask(params.task, params.direction, steps, scope);
						mutated = true;
						const number = backlog.taskNumbers(scope).get(task.id) ?? task.id;
						output = `Moved task ${number} "${task.title}" ${params.direction} by ${steps}.`;
						break;
					}
					default: throw new Error('Unsupported backlog action.');
				}

				if (mutated) {
					// Live status: the footer's task count must not wait for the
					// settle to reflect mutations made mid-turn.
					await commitBacklog(todoPath, backlog, ctx, scope);
					if (state?.enabled && state.todoPath === todoPath) {
						const selected = params.action === 'checkpoint' && params.task
							? backlog.findTaskByNumber(params.task, scope)
							: params.action === 'move' ? undefined : activeTask(state, backlog);
						const saving = params.action === 'checkpoint';
						if (saving || state.activeTaskId !== selected?.id || state.activeTaskTitle !== selected?.title) {
							persistState({
								...state, activeTaskId: selected?.id, activeTaskTitle: selected?.title,
								checkpointKey: saving && selected?.checkpoint ? evidenceKey(String(selected.id), selected.checkpoint) : undefined,
								pendingFindings: finding ? [...new Set([...(state.pendingFindings ?? []), finding])] : state.pendingFindings
							});
						}
					}
				}
				if (state?.enabled && state.todoPath === todoPath) {
					refreshCounts(backlog, scope);
					updateStatus(ctx);
				}
				return {
					content: [{ type: 'text', text: output }],
					details: { action: params.action, task: params.task ?? null, preview }
				};
			});
		},
		renderResult(result, options) {
			const text =
				result.content
					.filter((part): part is { type: 'text'; text: string } => part.type === 'text')
					.map((part) => part.text)
					.join('\n') || 'Ralph backlog updated.';
			if (!options.isPartial && !options.expanded && result.details) {
				const { action, preview } = result.details as { action?: string; preview?: string[] };
				// Keep mutations and handoff instructions visible. A read's full
				// result remains available to the model and in the expanded view.
				if (action === 'next' || action === 'search' || action === 'list') {
					const lines = (preview ?? [text.split('\n', 1)[0]!]).map(line => stripVTControlCharacters(line).replace(/\s+/g, ' '));
					return { invalidate() {}, render: (width: number) => lines.map(line => truncateToWidth(line, width)) };
				}
			}
			return new Markdown(options.isPartial ? '> Ralph backlog…' : text, 0, 0, getMarkdownTheme());
		}
	});

	const draftBacklog = (todoPath: string) => {
		try {
			return Backlog.open(todoPath, { readOnly: true });
		} catch (error) {
			if (state?.enabled || !isMissingFileError(error)) throw error;
			return Backlog.empty();
		}
	};

	// A draft is a conversation, not extra input for the current auto task.
	const keepDraftInChat = (ctx: ExtensionContext, body: string, returnedToChat = false) => {
		setGoalDraft(ctx, body, returnedToChat);
		if (state?.enabled && !pausedForDraft()) {
			pauseLoop(ctx, 'Ralph auto paused for goal drafting. Use /ralph draft to review or /ralph resume to continue auto.', 'draft');
		} else {
			updateStatus(ctx);
		}
	};

	// Only a confirmed follow-up can archive an approved goal. Do not hold the
	// backlog lock across user input; revalidate at the actual start.
	const reviewGoal = async (ctx: ExtensionContext, body: string | undefined, action: 'draft' | 'propose' | 'review-draft', signal?: AbortSignal): Promise<ConfirmedGoal | undefined> => {
		if (!body?.trim()) throw new Error(`${action} requires a non-empty body with the objective and acceptance criteria.`);
		const source = state;
		if (confirmedGoal || (source?.enabled && source.mode !== 'auto')) {
			throw new Error('A Ralph loop is already active or starting.');
		}
		const switching = source?.enabled;
		if (switching) {
			if (source.blocked) throw new Error('Ralph is waiting for a decision. See /ralph review before switching goals.');
			if (source.stopRequested) throw new Error('Ralph is stopping. Retry /ralph draft once it stops.');
			if (source.cycleQueued || source.rolloverRequested || loopEscapePending || deferredFreshIteration || pendingRalphCompaction) {
				throw new Error('Ralph is handing off auto work. Finish the handoff or use /ralph stop before /ralph draft.');
			}
			// Only the idle user command can reopen an existing draft from
			// an ordinary pause (including pauses saved before draftPaused).
			if (source.paused && !pausedForDraft() && action !== 'review-draft') {
				throw new Error('Propose when auto is running, not paused. The user can reopen a saved draft with /ralph draft.');
			}
		}
		if (!ctx.hasUI) throw new Error('Goal proposals require interactive review. Use --ralph-goal or /ralph set-goal instead.');
		signal?.throwIfAborted();
		const todoPath = autoTodoPath(ctx);
		if (switching && source.todoPath !== todoPath) throw new Error('The active auto loop belongs to a different session backlog.');
		const backlog = draftBacklog(todoPath);
		const previous = backlog.goal();
		if (blocksGoalDraft(previous?.status)) {
			if (goalDraft) setGoalDraft(ctx);
			throw new Error('This session already has a goal. Only the user can edit it in /ralph.');
		}
		if (action === 'draft') {
			keepDraftInChat(ctx, body.trim(), goalDraft?.returnedToChat);
			return;
		}
		const snapshot = proposalSnapshot(backlog);
		const counts = backlog.counts();
		const configuredCommitPolicy = config.commitPolicy;
		let commitPolicy = configuredCommitPolicy;
		const context = previous
			? `Archives the approved goal, its evidence and ${counts.completed} completed task${counts.completed === 1 ? '' : 's'} in Goal history. ` +
				(counts.open ? `Carries over ${counts.open} open task${counts.open === 1 ? '' : 's'}. ` : 'Starts a fresh plan. ')
			: counts.total ? `Keeps all lists (${counts.open} open / ${counts.total} tasks). ` +
				(counts.completed ? 'Prior completions stay in the backlog but do not count toward this goal’s plan. ' : '') : '';
		const summary = `${context}Completion still requires your approval.`;
		const tasks = switching || previous ? backlog.listTasks().filter(task => !task.done).map(task =>
			`• ${task.category ? `[${task.category}] ` : ''}${task.title}`) : [];
		const title = switching ? 'Switch from the auto loop to this goal?' : previous ? 'Archive the approved goal and start this one?' : 'Save this goal and start Ralph?';
		let edited = body.trim();
		let accepted = false;
		const checkSession = () => {
			signal?.throwIfAborted();
			if (source !== state || confirmedGoal || todoPath !== autoTodoPath(ctx)) throw new Error('Ralph session changed during goal review.');
		};
		// In the terminal, review the formatted proposal first. Editing always
		// returns to review; only an explicit start can authorize the switch.
		while (true) {
			if (ctx.mode === 'tui') {
				const choice = await ctx.ui.custom<ReviewChoice>((tui, theme, keybindings, done) => createGoalReview({
					title, summary, commitPolicy, tasks, goal: edited, theme, keybindings, done,
					height: () => tui.terminal.rows,
					requestRender: () => tui.requestRender()
				}), { overlay: true, overlayOptions: { width: '100%', maxHeight: '100%' } });
				checkSession();
				if (!choice || choice.action === 'chat') break;
				commitPolicy = choice.commitPolicy;
				if (choice.action === 'start') {
					accepted = true;
					break;
				}
			}
			const input = (await ctx.ui.editor('Edit goal · Esc returns to chat with the previous draft', edited))?.trim();
			checkSession();
			if (!input) break;
			edited = input;
			if (ctx.mode !== 'tui') {
				accepted = await ctx.ui.confirm(title, [summary, `Commit policy: ${commitPolicy}.`, ...tasks, 'No: keep this draft for refinement in chat.', '', edited].join('\n'));
				checkSession();
				break;
			}
		}
		if (!accepted) {
			keepDraftInChat(ctx, edited, true);
			return;
		}
		return { source, body: edited, todoPath, snapshot, configuredCommitPolicy, commitPolicy };
	};

	// Read/update the single goal of the ralph-format backlog. The goal is the
	// user's contract: the model is read-only on its title and body and may
	// only change the goal's state through this tool. With an active loop it
	// targets the loop's backlog; otherwise the session's ralph file, so the
	// goal can be inspected from chat anytime.
	pi.registerTool({
		name: 'ralph_goal',
		label: 'Ralph goal',
		description:
			`When the user asks to create a goal while idle or in auto, call propose alone to open review as soon as the goal is clear, including after clarifications. No separate permission to show review is needed. Use draft for unresolved questions or chat-only refinement. Drafting or cancelling pauses auto work. After cancellation wait for the user to request review again. Use a short objective, blank line, then ## Acceptance criteria with one bullet per criterion. Show reads the goal or draft. Omit body on propose to review the current draft. Only user confirmation starts or switches to the goal loop. After approval, draft the next goal in the same session; confirming it archives the approved goal and completed tasks, keeping open work. Use complete only in an iteration that started in re-evaluation. After the last task, finish recording and stop for automatic review. Submit evidence in a note and optional visual/manual observations. Report known failures as open tasks. Only the user can /ralph approve. See ${REFERENCE_DOC}.`,
		parameters: Type.Object({
			action: Type.Union([
				Type.Literal('draft'),
				Type.Literal('propose'),
				Type.Literal('show'),
				Type.Literal('checkpoint'),
				Type.Literal('complete'),
				Type.Literal('withdraw')
			]),
			body: Type.Optional(Type.String({ description: 'Full goal text for draft or propose. Omit for propose to review the current draft.' })),
			finding: Finding,
			observations: Type.Optional(Type.Array(Type.Object({
				criterion: Type.String(),
				method: Type.Union([Type.Literal('visual'), Type.Literal('manual')]),
				status: Type.Union([Type.Literal('model-observed'), Type.Literal('needs-human')]),
				steps: Type.String(), expected: Type.String(),
				actual: Type.String({ description: 'What you saw or why a human must check.' }),
				artifact: Type.Optional(Type.String({description: 'Local evidence path relative to project root.'})),
				required: Type.Optional(Type.Boolean({ description: 'The user requires this artifact.' }))
			}))),
			note: Type.Optional(
				Type.String({
					description:
					'Checkpoint note (checkpoint), completion evidence (complete), or withdrawal note describing what is missing (withdraw).'
				})
			)
		}),
		executionMode: 'sequential',
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			if (params.action === 'draft' || params.action === 'propose') {
				const body = params.body ?? (params.action === 'propose' ? goalDraft?.body : undefined);
				const proposal = await reviewGoal(ctx, body, params.action, signal);
				if (proposal) confirmedGoal = proposal;
				const text = proposal
					? 'Goal confirmed. Stop here; Ralph will start the goal loop when this turn ends.'
					: (params.action === 'propose' ? 'Start cancelled. ' : '') + draftMessage();
				// Review ends the turn even on cancellation. A plain draft can
				// still be followed by a clarification question in chat.
				const terminate = params.action === 'propose';
				return { content: [{ type: 'text', text }], details: { action: params.action }, terminate };
			}
			// Target: the active loop's backlog, else the session's ralph file.
			const todoPath = state?.enabled ? state.todoPath : autoTodoPath(ctx);
			return withBacklogLock(todoPath, async () => {
				let backlog = params.action === 'show' && goalDraft ? draftBacklog(todoPath) : await loadTargetBacklog(todoPath, 'ralph_goal');
				const goal = backlog.goal();
				if (blocksGoalDraft(goal?.status) && goalDraft) setGoalDraft(ctx);

				let mutated = false;
				let output: string;
				let finding: string | undefined;
				switch (params.action) {
					case 'show': {
						if (goalDraft || !goal) {
							output = goalDraft ? `Goal draft (not started):\n${goalDraft.body}` : `No goal in ${todoPath}.`;
							break;
						}
						output = formatGoal(goal) + (goal.receipt ? '\n' + reviewSummary(goal.receipt) : '');
						break;
					}
					case 'checkpoint': {
						if (!state?.enabled) throw new Error('checkpoint requires an active Ralph loop (start one with /ralph start).');
						if (state.mode !== 'goal') {
							throw new Error('checkpoint requires an active goal loop (start one with /ralph start --goal).');
						}
						if (!params.note?.trim()) throw new Error('checkpoint requires a note.');
						if (!goal) throw new Error(`no goal in ${todoPath}`);
						if (params.finding) finding = findingKey('goal', params.finding.experiment, params.finding.result);
						backlog.setGoalCheckpoint(params.note.trim(), state.iteration);
						mutated = true;
						const base = `Checkpoint recorded for the goal (iteration ${state.iteration}). ${state.cycleQueued ? 'Stop after recording.' : 'Continue working.'}`;
						const cap = state.checkpointCapChars;
						output =
							cap > 0 && params.note.trim().length > cap
								? `${base}${checkpointOverCapNote(params.note.trim().length, cap)}`
								: base;
						break;
					}
					case 'complete': {
						if (!state?.enabled) throw new Error('complete requires an active Ralph loop (start one with /ralph start).');
						if (state.mode !== 'goal') {
							throw new Error('complete requires an active goal loop (start one with /ralph start --goal).');
						}
						if (!params.note?.trim()) throw new Error('complete requires the verification evidence note.');
						if (!goal) throw new Error(`no goal in ${todoPath}`);
						if (goal.status !== 'open') {
							throw new Error(`cannot complete the goal: it is ${goal.status} (complete requires open)`);
						}
						const open = backlog.counts().open;
						if (open > 0) {
							throw new Error(`cannot complete the goal: ${open} task${open === 1 ? '' : 's'} still open`);
						}
						if (baselineGoalPhase(state) !== 're-evaluation') {
							throw new Error('Goal completion requires an iteration that started in re-evaluation. Plan and complete the tasks first, then finish recording and stop. Ralph starts a fresh review automatically.');
						}
						const iteration = state.iteration;
						requireWorkersSettled();
						const receipt = await verifyGoal(ctx.cwd, getAgentDir(), goal.body, params.observations, signal);
						// Commands can run for minutes; never overwrite intervening user edits.
						backlog = Backlog.open(todoPath);
						signal?.throwIfAborted();
						if (!state?.enabled || state.mode !== 'goal' || state.todoPath !== todoPath || state.iteration !== iteration ||
							state.stopRequested || state.paused || state.blocked || backlog.goal()?.body !== goal.body || backlog.counts().open) {
							throw new Error('Goal, backlog or loop changed during verification; re-evaluate before claiming.');
						}
						requireWorkersSettled();
						backlog.claimGoal(params.note, receipt);
						mutated = true;
						output = `The goal is claimed and Ralph is paused. Verification evidence:\n${reviewSummary(receipt)}\n${params.note.trim()}\n\nOnly the user can accept the goal, with /ralph approve. If the user replies with changes needed, call ralph_goal with action "withdraw" and a note describing what is missing.`;
						break;
					}
					case 'withdraw': {
						if (!state?.enabled) throw new Error('withdraw requires an active Ralph loop (start one with /ralph start).');
						if (state.mode !== 'goal') {
							throw new Error('withdraw requires an active goal loop (start one with /ralph start --goal).');
						}
						if (!params.note) throw new Error('withdraw requires a note describing what is missing.');
						if (!goal) throw new Error(`no goal in ${todoPath}`);
						backlog.withdrawGoal(params.note.trim());
						mutated = true;
						output = `The goal is open again; the withdrawal note is its checkpoint. Continue working on the remaining work.`;
						break;
					}
					default:
						throw new Error('Only the user can approve a claimed goal with /ralph approve.');
				}

				if (mutated) {
					try {
						backlog.save(todoPath);
					} catch (error) {
						throw new Error(`could not write ${todoPath}: ${error instanceof Error ? error.message : String(error)}`);
					}
					if (state?.enabled && state.todoPath === todoPath) {
						workerTool.revalidatePaused();
						if (params.action === 'checkpoint') {
							persistState({ ...state, checkpointKey: evidenceKey('goal', params.note!.trim()),
								pendingFindings: finding ? [...new Set([...(state.pendingFindings ?? []), finding])] : state.pendingFindings });
						}
						goalState = backlog.goal()?.status;
						if (params.action === 'complete') awaitGoalReview(ctx, `${reviewSummary(backlog.goal()?.receipt)}\n${backlog.goal()?.evidence}`);
						else {
							if (params.action === 'withdraw' && state.blocked) {
								persistState({ ...state, blocked: false, blockedItem: undefined, paused: false });
							}
							updateStatus(ctx);
						}
					}
				}
				return {
					content: [{ type: 'text', text: output }],
					details: { action: params.action },
					...(params.action === 'complete' ? { terminate: true } : {})
				};
			});
		},
		renderResult(result, options) {
			const text =
				result.content
					.filter((part): part is { type: 'text'; text: string } => part.type === 'text')
					.map((part) => part.text)
					.join('\n') || 'Ralph goal updated.';
			return new Markdown(options.isPartial ? '> Ralph goal…' : text, 0, 0, getMarkdownTheme());
		}
	});

	/**
	 * Compute the next iteration's state from the on-disk backlog (the cycle
	 * logic diffs the SQLite file against the iteration baseline). Shared by
	 * the same-session cycle and the session rollover. Stops the loop (with a
	 * notification) and returns undefined when the loop is done (backlog
	 * exhausted / goal complete / max iterations reached).
	 */
	const prepareNextIteration = (ctx: ExtensionContext): { current: Backlog; next: RalphState } | undefined => {
		if (!state?.enabled) return undefined;
		const current = Backlog.open(state.todoPath);
		// Goal mode is done when the goal is done, not when the plan is
		// exhausted: an empty plan is the planning state. Auto mode never
		// stops on an empty backlog: the session category starts empty.
		if (state.mode !== 'goal' && state.mode !== 'auto' && isBacklogFinished(current, state?.category)) {
			stopLoop(ctx, 'Ralph loop stopped because all TODO items are complete');
			return undefined;
		}
		// Goal mode: never start a fresh iteration once the goal is done.
		if (state.mode === 'goal' && goalStatus(current) === 'done') {
			stopLoop(ctx, 'Ralph goal loop stopped because the goal is complete');
			return undefined;
		}
		const counts = refreshCounts(current, countCategory(state));
		const taskChanged = state.taskNumber !== undefined && state.taskNumber !== counts.current;
		const next: RalphState = {
			...state,
			baseline: snapshotBaselineFrom(current, countCategory(state)),
			baselineTime: Date.now(),
			iteration: state.iteration + 1,
			pendingFindings: undefined,
			nudgedIds: undefined,
			autoReadKeys: undefined,
			continuationPending: false,
			handoffRetried: false,
			checkpointKey: undefined,
			activeTaskId: activeTask(state, current)?.id,
			worktreeNote: activeTask(state, current) ? worktreeNote(ctx.cwd) : undefined,
			taskIteration: taskChanged ? 1 : state.taskIteration + 1,
			taskNumber: currentTaskNumber(counts.current),
			cycleQueued: false,
			cycleReason: undefined,
			cycleCheckpointing: false,
			// A pending rollover request does not leak into the next iteration
			// (the rollover or a --cancel already consumed or cleared it).
			rolloverRequested: false,
			// The reload (if any) is dispatched at this cycle boundary;
			// the flag must not leak into a later, unrelated cycle.
			// (cycleNote is kept: it is descriptive, only read while the
			// model-requested reason is active, and overwritten by the next
			// model-requested cycle.)
			reloadRequested: undefined
		};
		if (next.iteration > next.maxIterations) {
			const phase = baselineGoalPhase(next) ?? 'execution';
			const restart = '/ralph start' + (state.mode === 'goal' ? ' --goal' : '') +
				(state.category && state.mode !== 'auto' ? ' --category ' + JSON.stringify(state.category) : '');
			stopLoop(ctx, `Ralph loop stopped after reaching the maximum of ${next.maxIterations} iterations. Next: ${phase}. Resume with ${restart}.`);
			return undefined;
		}
		next.progress = progressAtHandoff(state, current, ctx.cwd);
		if (next.progress && state.maxStalledIterations && next.progress.streak >= state.maxStalledIterations) {
			const note = activeTask(state, current)?.checkpoint ?? current.goal()?.checkpoint;
			persistState({ ...state, progress: next.progress, stallPaused: true, cycleCheckpointing: false });
			pauseLoop(ctx, `Ralph paused: ${next.progress.streak} handoffs with ${next.progress.reason}. ${note?.slice(0,600) ?? 'Review the next task.'} Use /ralph resume with direction.`);
			return undefined;
		}
		return { current, next };
	};

	const startFreshIteration = (ctx: ExtensionContext, resumeNote?: string) => {
		void (async () => {
			const prep = prepareNextIteration(ctx);
			if (!prep || !state) return;
			const { current, next } = prep;
			const reason = state.cycleReason ?? 'completed-task';
		try {
				// Rollover: a scheduled /ralph rollover, or the opt-in slowness
				// probe at this boundary, moves the fresh iteration to a new pi
				// session instead of a same-session context cut. The switch needs
				// a command context (session control is command-only), so it is
				// dispatched as the /ralph rollover --now command — executed
				// immediately, or deferred until this settle finishes. The
				// request flag stays set: the command clears it on success, and a
				// failed dispatch retries at the next boundary.
				const slowness = config.rollover.enabled
					? probeSessionHealth(measureSessionHealth(ctx), config.rollover)
					: { reason: undefined };
				if (state.rolloverRequested || slowness.reason !== undefined) {
					ctx.ui.notify(
						state.rolloverRequested
							? 'Ralph session rollover: the loop moves to a new session at this cycle boundary.'
							: `Ralph session rollover: the session is slowing down the UI (${slowness.reason}) — the loop moves to a new session.`,
						'info'
					);
					pi.sendUserMessage('/ralph rollover --now', { expandPromptTemplates: true });
					return;
				}
				persistState(next);
				updateStatus(ctx);

				// Keep the audit trail in this session. With compaction mode on,
				// hide the finished iteration: an extension-provided compaction
				// (no LLM call) cuts the TUI and the model context at the
				// recording prompt, and the summary, boundary marker, and prompt
				// are sent only after the compaction settles (or fails) so they
				// land after the cut. With compaction mode off, the finished
				// iteration stays visible in the TUI and the three messages are
				// sent directly — the boundary marker alone keeps the model
				// context clean. The summary is sent BEFORE the boundary: the
				// context handler slices the model context at the last boundary,
				// so the summary stays in the session (audit trail, TUI) but is
				// dropped from the model context — the model checks its own
				// progress with the ralph_todo/ralph_goal tools.
				freshIterationPending = true;
				updateStatus(ctx);
				const completion = completionSummary(current, state.loopStart, next.category, state.checkpointCapChars);
				const finishCycle = (note = resumeNote) => {
					if (!state?.enabled || state.blocked) return;
					if (state.paused) {
						deferredFreshIteration = finishCycle;
						return;
					}
					if (completion) {
						pi.sendMessage(
							{ customType: COMPLETION_SUMMARY_TYPE, content: completion, display: true },
							{ triggerTurn: false, deliverAs: 'followUp' }
						);
					}
					pi.sendMessage(
						{
							customType: CONTEXT_BOUNDARY_TYPE,
							content:
								reason === 'context-limit'
									? 'Start of a fresh Ralph iteration after a durable context checkpoint.'
									: 'Start of a new independent Ralph iteration.',
							display: false
						},
						{ triggerTurn: false, deliverAs: 'followUp' }
					);
					const prompt = iterationPrompt(state, reason);
					sendInstruction(note ? `${prompt}\n\n${resumeWithExtraInfoPrompt(note)}` : prompt, 'followUp');
				};
				if (!config.compactionMode) {
					finishCycle();
					return;
				}
				const anchor = ctx.sessionManager
					.getBranch()
					.findLast((entry) => (entry.type === 'custom_message' && entry.customType === RECORDING_TYPE) ||
						(entry.type === 'message' && entry.message.role === 'user'));
				pendingRalphCompaction = {
					summary:
						completion ??
						`Ralph loop: the previous iteration ended (${reason}). No tasks have been completed or checkpointed in this loop yet; the durable state is in the backlog and the repository.`,
					anchorId: anchor?.id
				};
				ctx.compact({
					onComplete: () => finishCycle(),
					onError: (error) => {
						// Clear the pending compaction: the hook only consumes it when
						// pi actually runs the compaction, so a gate failure ("Nothing
						// to compact") must not leave it set for a later, unrelated
						// compaction (e.g. the user's /compact).
						pendingRalphCompaction = undefined;
						// An aborted compaction (user Escape) must not start a new
						// turn. Expected gate failures ("Nothing to compact" when the
						// iteration is smaller than compaction.keepRecentTokens,
						// "Already compacted" when a concurrent compaction won)
						// proceed without the TUI clear: the boundary marker still
						// keeps the model context clean.
						if (/abort|cancel/i.test(error.message)) {
							ctx.ui.notify('Ralph cycle compaction was aborted; the loop continues on the next settle.', 'warning');
							return;
						}
						// The iteration was too small to compact and stays visible in
						// the TUI: say so once per loop, where the user actually
						// notices it, instead of speculating at loop start.
						if (!compactionGateNotified && /nothing to compact/i.test(error.message)) {
							compactionGateNotified = true;
							ctx.ui.notify(
								'Ralph cycle compaction was skipped: the finished iteration is smaller than pi\'s compaction.keepRecentTokens and stays visible in the TUI. Set "compaction": { "keepRecentTokens": 1000 } in settings.json to hide every cycle.',
								'warning'
							);
						}
						finishCycle();
					}
				});
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				if (state) {
					persistState({
						...state,
						cycleQueued: false,
						cycleReason: undefined,
						cycleCheckpointing: false
					});
				}
				updateStatus(ctx);
				ctx.ui.notify(`Ralph loop could not continue: ${message}`, 'error');
			}
		})();
	};

	/**
	 * Roll the active loop over to a new pi session now (the /ralph rollover
	 * --now path — manual, or dispatched at the cycle boundary by
	 * startFreshIteration). The loop is handed off, not stopped: the old
	 * session's loop is terminated (a later resume of it must not re-run the
	 * loop — the new session's continuedFrom links the two), the backlog file
	 * is copied into the new session (the old file recorded as a source: the
	 * lineage, and a guard against a later double import), the loop state —
	 * iteration count against maxIterations, category, pending decision — is
	 * carried with the continuedFrom lineage (shown in the status bar and
	 * `/ralph status`, not in the iteration prompt).
	 */
	const rolloverNow = async (ctx: ExtensionCommandContext): Promise<void> => {
		if (!state?.enabled) {
			ctx.ui.notify('No active Ralph loop to roll over.', 'info');
			return;
		}
		if (state.paused || state.blocked) {
			ctx.ui.notify('Resume or resolve the pending decision before rolling over.', 'warning');
			return;
		}
		if (!ctx.isIdle()) {
			ctx.ui.notify('Wait for the current agent run to finish before rolling over.', 'warning');
			return;
		}
		const prep = prepareNextIteration(ctx);
		if (!prep || !state) return; // the loop stopped (notified)
		const { current, next } = prep;
		const reason = state.cycleReason ?? 'iteration-ended';
		// The completion summary diffs the carried loop-start snapshot against
		// the on-disk backlog — computed here (old session) and re-sent in the
		// new session, so the loop's progress so far travels with the loop.
		const completion = completionSummary(current, state.loopStart, next.category, state.checkpointCapChars);
		const previous = state;
		const oldSessionId = ctx.sessionManager.getSessionId();
		const oldSessionFile = ctx.sessionManager.getSessionFile() ?? '';
		const carriedDndOverride = dndOverride;
		const carriedAutoOverride = autoOverride;
		// The transcript carries loop progress, not the config window's temporary
		// settings. The slash commands retain their existing rollover behavior.
		const durable = Object.keys(sessionConfig).some(key => !isWorkerSetting(key))
			? resolvedLoop({ ...profileStack(ctx), session: {} }) : undefined;
		const carriedLoop = durable ? {
			...next,
			cycleOn: durable.cycleOn[next.mode],
			commitPolicy: next.configuredCommitPolicy === undefined ? durable.commitPolicy : next.commitPolicy,
			dndMode: carriedDndOverride ?? durable.dndMode,
			maxIterations: durable.maxIterations,
			maxStalledIterations: durable.maxStalledIterations,
			checkpointCapChars: durable.checkpointCapChars,
			contextThreshold: contextThresholdFor(durable, ctx)
		} : next;
		// The old session's model selection: a new session resolves its model
		// and thinking level from the configured defaults (an empty session
		// has nothing to restore from), so the rollover carries the selection
		// in the loop state (applied to the live runtime by the new
		// instance's session_start) and records it on the new session's
		// branch (setup, restored natively on a later resume).
		const carriedSelection: CarriedSelection | undefined = ctx.model
			? { provider: ctx.model.provider, modelId: ctx.model.id, thinkingLevel: ctx.thinkingLevel }
			: undefined;
		persistState({
			...previous,
			enabled: false,
			cycleQueued: false,
			cycleReason: undefined,
			cycleCheckpointing: false,
			cycleNote: undefined,
			rolloverRequested: false,
			reloadRequested: undefined
		});
		const srcPath = next.todoPath;
		// The carried state is written by the new session's SessionManager in
		// setup() — the old extension instance's pi facade goes stale the moment
		// the session is replaced (the runtime tears it down), so nothing must
		// be sent through `pi` from within withSession. The new instance's
		// session_start (re-issued by the runtime host after setup) restores
		// the state from that entry, then withSession delivers the iteration
		// prompt through the fresh replacement context (rctx).
		const result = await ctx.newSession({
			parentSession: oldSessionFile,
			// The new session's ralph file is a wholesale copy of the old
			// session's backlog (tasks, goal, completion log, checkpoints,
			// source records) — the new session simply has its file.
			setup: (sm) => {
				const dest = join(getAgentDir(), AUTO_TODO_DIR, `${sm.getSessionId()}.db`);
				try {
					copyFileSync(srcPath, dest);
					const target = Backlog.open(dest);
					target.addSource(srcPath);
					target.save(dest);
				} catch {
					// Reported in withSession, where the new session's UI lives.
				}
				// Rollover continues the same Ralph session even though Pi opens a
				// new transcript. Restore explicit overrides before config resolution
				// can replace them with directory defaults.
				if (carriedDndOverride !== undefined) sm.appendCustomEntry(DND_OVERRIDE_TYPE, carriedDndOverride);
				if (carriedAutoOverride !== undefined) sm.appendCustomEntry(AUTO_OVERRIDE_TYPE, carriedAutoOverride);
				// The carried state: the new session's ralph file plus the
				// continuedFrom lineage. Written before the new instance's
				// session_start runs, so its branch scan restores exactly this
				// state (the loop keeps running in the new session).
				sm.appendCustomEntry(STATE_TYPE, {
					...carriedLoop,
					todoPath: dest,
					continuedFrom: { sessionId: oldSessionId, sessionPath: oldSessionFile, iteration: next.iteration },
					carriedSelection
				});
				// The old session's model selection, recorded on the new branch
			// before the state entry: pi restores it on a later resume of the
			// new session; the new instance's session_start (re-issued by the
			// host after setup) applies the carried state's selection to the
			// live runtime now, since a fresh session otherwise starts on the
			// configured defaults.
				if (carriedSelection) sm.appendModelChange(carriedSelection.provider, carriedSelection.modelId);
				if (carriedSelection?.thinkingLevel) sm.appendThinkingLevelChange(carriedSelection.thinkingLevel);
				return Promise.resolve();
			},
			withSession: async (rctx) => {
				const todoPath = autoTodoPath(rctx);
				const carried: RalphState = {
					...carriedLoop,
					todoPath,
					continuedFrom: { sessionId: oldSessionId, sessionPath: oldSessionFile, iteration: next.iteration },
					carriedSelection
				};
				// Memory-only (no appendEntry: the entry is written in setup on the
				// new session's manager, and the old pi facade is stale anyway):
				// the new instance restores this state from that entry, and the
				// status render below shows it on the new session's surface at once.
				state = carried;
				updateStatus(rctx);
				if (!existsSync(todoPath)) {
					rctx.ui.notify('Rollover: the backlog copy failed — the new session starts with an empty ralph file.', 'error');
				}
				if (completion) {
					rctx.sendMessage(
						{ customType: COMPLETION_SUMMARY_TYPE, content: completion, display: true },
						{ triggerTurn: false, deliverAs: 'followUp' }
					);
				}
				// No CONTEXT_BOUNDARY marker: the fresh session has no prior
				// iteration context to cut. Delivered on the fresh replacement
				// context — the old pi facade is stale after the replacement.
				void rctx.sendUserMessage(iterationPrompt(carried, reason), { deliverAs: 'followUp' });
			}
		});
		if (result.cancelled) {
			// The session switch was cancelled (an extension's before-switch
			// hook): restore the loop exactly as it was (queued cycle intact).
			persistState(previous);
			ctx.ui.notify('Session rollover was cancelled — the loop continues in this session.', 'warning');
			return;
		}
	};

	/**
	 * Set up the auto loop's durable state: the per-session auto backlog
	 * (<session-id>.db in the global agent directory) with its
	 * auto-created session category, the loop state, and the ralph_todo tool
	 * activation. Shared by /ralph start and the context-budget intercept
	 * (auto mode "on"). Returns undefined (with a notification) when the setup
	 * fails.
	 */
	const setupAutoLoop = async (ctx: ExtensionContext): Promise<RalphState | undefined> => {
		const todoPath = autoTodoPath(ctx);
		try {
		let backlog: Backlog;
		try {
			backlog = Backlog.open(todoPath);
		} catch (error) {
			if (isMissingFileError(error)) {
				backlog = Backlog.empty();
			} else {
				ctx.ui.notify(
					`Ralph auto mode needs a ralph-format backlog: ${error instanceof Error ? error.message : String(error)}. Delete or replace the file first.`,
					'warning'
				);
				return undefined;
			}
		}
		const category = autoCategoryName(ctx.sessionManager.getSessionName());
		// A restarted loop continues the session's existing category.
		if (!backlog.categories().includes(category)) backlog.createList(category);
		backlog.save(todoPath);
		const counts = refreshCounts(backlog, undefined, false);
			const next: RalphState = {
				enabled: true,
				todoPath,
				// The auto loop's diff scope is every list (countCategory).
				...progressStart(ctx.cwd, todoPath, config),
				loopStart: snapshotLoopStartFrom(backlog),
				baseline: snapshotBaselineFrom(backlog),
				baselineTime: Date.now(),
				iteration: 1,
				taskIteration: 1,
				taskNumber: currentTaskNumber(counts.current),
				maxIterations: config.maxIterations,
				checkpointCapChars: config.checkpointCapChars,
				contextThreshold: contextThresholdFor(config, ctx),
				dndMode: effectiveDndMode(),
				cycleQueued: false,
				cycleReason: undefined,
				cycleCheckpointing: false,
				stopRequested: false,
				paused: false,
				blocked: false,
				blockedItem: undefined,
				mode: 'auto',
				cycleOn: cycleOnFor('auto', config),
				commitPolicy: config.commitPolicy,
				category,
				checkpointHandoff: true
			};
			persistState(next);
			syncToolActivation();
			updateStatus(ctx);
			compactionGateNotified = false;
			ctx.ui.notify(`Ralph auto loop: state in ${todoPath}, session category "${category}"`, 'info');
			return next;
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			ctx.ui.notify(`Ralph auto loop could not start: ${message}`, 'error');
			return undefined;
		}
	};

	/**
	 * Arm the auto loop at the context budget (auto mode "on"). The promise
	 * cache keeps a burst of streaming updates from arming two loops.
	 */
	const armAutoLoop = (ctx: ExtensionContext) => {
		// Don't start background work in the middle of draft refinement.
		if (goalDraft) return Promise.resolve(undefined);
		if (!autoArmInFlight) {
			autoArmInFlight = setupAutoLoop(ctx).finally(() => {
				autoArmInFlight = undefined;
			});
		}
		return autoArmInFlight;
	};

	// Shared by /ralph start and the GUI (the backlog view's s key): the same
	// validation (idle, known category, open tasks) and the same state setup.
	const startLoop = async (ctx: ExtensionContext, files: RalphStartFiles, proposal?: ConfirmedGoal): Promise<void> => {
		// Recheck under the backlog lock. Replace the auto loop directly only
		// after validation and save, so a failed switch never stops it.
		if (proposal && proposal.source !== state) {
			ctx.ui.notify('Ralph loop changed during review. Propose the goal again.', 'warning');
			return;
		}
		if (state?.enabled && !(proposal && files.goal && state.mode === 'auto')) {
			ctx.ui.notify('Ralph loop is already active — /ralph stop to end it first', 'info');
			return;
		}
		if (!ctx.isIdle()) {
			ctx.ui.notify('Wait for the current agent run to finish before starting Ralph', 'warning');
			return;
		}

		const { category: requestedCategory, goal } = files;
		// Every loop runs on the session's ralph file (<session-id>.db in the
		// global agent directory). The auto loop is selected by the auto mode
		// setting (on): a plain /ralph start uses it with an auto-created
		// session category. An explicit --goal start is unaffected.
		const auto = !goal && autoModeEnabled();
		const todoPath = autoTodoPath(ctx);
		let category = requestedCategory;
		try {
			let backlog: Backlog;
			if (auto) {
				if (requestedCategory !== undefined) {
					ctx.ui.notify(
						'Auto mode manages its own session category; use /ralph auto off to start with a custom category.',
						'warning'
					);
					return;
				}
				const next = await setupAutoLoop(ctx);
				if (!next) return;
				pi.sendUserMessage(iterationPrompt(next));
				return;
			} else {
				// The session's ralph file is created when missing (like the
				// auto loop); an existing file must be a ralph-format backlog.
				try {
					backlog = Backlog.open(todoPath);
				} catch (error) {
					if (isMissingFileError(error)) {
						backlog = Backlog.empty();
					} else {
						ctx.ui.notify(
							`Ralph loops run on ralph-format backlogs only: ${error instanceof Error ? error.message : String(error)}. Delete or replace the file first.`,
							'warning'
						);
						return;
					}
				}
				// The baseline is the backlog as the loop starts; the goal-mode
				// list creation below mutates the same in-memory store before
				// the loop state is set.
				if (goal) {
					if (proposal) {
						if (todoPath !== proposal.todoPath || blocksGoalDraft(goalStatus(backlog)) || config.commitPolicy !== proposal.configuredCommitPolicy ||
							proposalSnapshot(backlog) !== proposal.snapshot) {
							ctx.ui.notify('Ralph backlog or settings changed during review. Propose the goal again.', 'warning');
							return;
						}
						if (backlog.goal()) backlog.startFollowUp(proposal.body);
						else backlog.startFirstGoal(proposal.body);
					}
					const goalRecord = backlog.goal();
					if (!goalRecord) {
						ctx.ui.notify(`Ralph goal loop will not start because ${todoPath} has no goal`, 'warning');
						return;
					}
					if (goalRecord.status === 'done') {
						ctx.ui.notify('Ralph goal loop will not start because the goal is already complete', 'info');
						return;
					}
				}
				if (requestedCategory !== undefined && !backlog.categories().includes(requestedCategory) && goal) {
					// The goal loop's planning iteration works in the plan's list:
					// create a requested new list up front (the task loop refuses
					// an empty scope below instead).
					backlog.createList(requestedCategory);
				}
				// Goal mode allows zero open tasks: an empty plan is the planning
				// state, not a finished loop.
				if (!goal) {
					const counts = backlog.counts();
					if (counts.total === 0) {
						ctx.ui.notify(
							'Ralph loop will not start: the session backlog is empty — add tasks first (ralph_todo action "add" or /ralph import).',
							'info'
						);
						return;
					}
					if (requestedCategory !== undefined && backlog.listTasks(requestedCategory).length === 0) {
						ctx.ui.notify(`Ralph loop will not start because category "${requestedCategory}" has no tasks`, 'info');
						return;
					}
					if (isBacklogFinished(backlog, requestedCategory)) {
						ctx.ui.notify('Ralph loop will not start because all TODO items are complete', 'info');
						return;
					}
				}
				// Persist the (possibly new or list-extended) backlog.
				backlog.save(todoPath);
			}
			const counts = refreshCounts(backlog, category, goal);
			if ((goalDraft || proposal) && blocksGoalDraft(goalState)) setGoalDraft(ctx);
			const next: RalphState = {
				enabled: true,
				todoPath,
				...progressStart(ctx.cwd, todoPath, config),
				loopStart: snapshotLoopStartFrom(backlog, category),
				baseline: snapshotBaselineFrom(backlog, category),
				baselineTime: Date.now(),
				iteration: 1,
				taskIteration: 1,
				taskNumber: currentTaskNumber(counts.current),
				maxIterations: config.maxIterations,
				checkpointCapChars: config.checkpointCapChars,
				contextThreshold: contextThresholdFor(config, ctx),
				dndMode: effectiveDndMode(),
				cycleQueued: false,
				cycleReason: undefined,
				cycleCheckpointing: false,
				stopRequested: false,
				paused: false,
				blocked: false,
				blockedItem: undefined,
				mode: goal ? 'goal' : 'tasks',
				cycleOn: cycleOnFor(goal ? 'goal' : 'tasks', config),
				commitPolicy: proposal?.commitPolicy ?? config.commitPolicy,
				configuredCommitPolicy: proposal && proposal.commitPolicy !== config.commitPolicy ? config.commitPolicy : undefined,
				checkpointHandoff: true,
				category
			};
			persistState(next);
			syncToolActivation();
			updateStatus(ctx);
			compactionGateNotified = false;
			if (goal && goalState === 'claimed') awaitGoalReview(ctx, `${reviewSummary(backlog.goal()?.receipt)}\n${backlog.goal()?.evidence}`);
			else pi.sendUserMessage(iterationPrompt(next));
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			ctx.ui.notify(
				`Could not start the Ralph loop on the session backlog ${todoPath}: ${message}`,
				'error'
			);
		}
	};

	const sendRecordingPrompt = (ctx: ExtensionContext, options?: { midTurn?: boolean }) => {
		if (!state) return;
		// Every cycle first records progress in a dedicated turn. That
		// turn's settled event starts the clean context that continues from the
		// recorded state instead of the old conversation.
		const prompt = recordingPromptFor(state, taskCount?.total ?? 0);
		// When the budget is crossed mid-turn, steer the instruction into the
		// running turn so the model stops at the next tool boundary instead of
		// the turn running on until it settles on its own.
		recordingDeferred = false;
		finishUp = { phase: 'recording', id: crypto.randomUUID() };
		sendInstruction(prompt, options?.midTurn ? 'steer' : 'followUp', RECORDING_TYPE, finishUp.id);
	};

	const queueCycle = (
		ctx: ExtensionContext,
		reason: CycleReason,
		options?: { midTurn?: boolean; currentBacklog?: Backlog; record?: boolean }
	) => {
		// Any queued cycle resolves a pending loop escape: the model complied
		// (or a cycle ran for another reason), so neither the enforcement nor
		// the settle fallback may fire on top of it.
		loopEscapePending = false;
		// A settle never starts new work while paused/blocked — except the
		// deferred (record: false) context-limit queueing, which is durable
		// state only: its recording prompt is delivered at the resolve
		// (blocked) or resume (paused) point.
		if (!state?.enabled || state.cycleQueued) return;
		if ((state.paused || state.blocked) && options?.record !== false) return;

		// For completed-task cycles, name the completed task(s) in the
		// recording prompt instead of making the model re-read the backlog to
		// find them: completion timestamps (with the baseline diff for records
		// without one) already identify them.
		const completedTasks =
			reason === 'completed-task' && options?.currentBacklog
				? completedTaskNumbers(state.baseline, options.currentBacklog, countCategory(state), state.baselineTime)
				: undefined;

		persistState({
			...state,
			cycleQueued: true,
			cycleReason: reason,
			cycleCheckpointing: true,
			completedTasks
		});
		updateStatus(ctx);

		// Every cycle first records progress in a dedicated turn — a durable
		// TODO checkpoint for context-limit, a completion record plus local commit
		// for completed-task. That turn's settled event starts the clean context
		// that continues from the recorded state instead of the old conversation.
		// When the budget is crossed mid-turn, steer the instruction into the
		// running turn so the model stops at the next tool boundary instead of the
		// turn running on until it settles on its own. record: false defers
		// the prompt to the caller: the loop-escape enforcement aborts the run
		// first, and an abort suppresses pi's queued continuations (user-Escape
		// semantics), so a followUp queued here would never be delivered
		// (session 01a0c400) — the settle handler delivers it instead.
		if (options?.record === false) {
			// The prompt is delivered later, where it is safe: the resume input
			// handler (paused) or ralph_resolve_decision (blocked).
			recordingDeferred = true;
			return;
		}
		sendRecordingPrompt(ctx, options);
	};

	// Dynamic tool loading (pi "defer_loading"): the four ralph tools stay
	// inactive until /ralph start activates them additively.
	// They carry no promptSnippet/promptGuidelines on purpose — activating a
	// tool with prompt metadata rebuilds the system prompt and invalidates the
	// cached prefix, even on providers with native deferred loading. All
	// behavioural rules live in the tool descriptions instead. The tool
	// definitions themselves are part of every request (rendered into the
	// prompt by the provider's chat template), so the tool set must also stay
	// stable mid-session: syncToolActivation only ever adds tools, and the
	// one addition that would otherwise land mid-session (ralph_todo when the
	// auto loop arms at the context budget) is moved to session start.

	/**
	 * A rollover continuation (state.continuedFrom): pi resolves a new
	 * (empty) session's model and thinking level from the configured
	 * defaults, and other extensions' session_start handlers may move the
	 * live model further (and append their own model_change entries to the
	 * branch) — so the selection to restore is the one the rollover itself
	 * captured (state.carriedSelection), never re-derived from the branch's
	 * latest entries. The host re-issues this session's session_start after
	 * the rollover's setup, before the fresh iteration's first turn, which
	 * is where the selection lands.
	 */
	const restoreContinuedSelection = async (ctx: ExtensionContext) => {
		const selection = state?.carriedSelection;
		if (!selection) return;
		if (ctx.model?.provider !== selection.provider || ctx.model?.id !== selection.modelId) {
			const model = ctx.modelRegistry.find(selection.provider, selection.modelId);
			if (!model) {
				ctx.ui.notify(`Rollover: the continued session's model ${selection.provider}/${selection.modelId} is not available.`, 'warning');
				return;
			}
			if (!(await pi.setModel(model))) {
				ctx.ui.notify(
					`Rollover: the continued session's model ${selection.provider}/${selection.modelId} has no configured auth.`,
					'warning'
				);
				return;
			}
		}
		if (selection.thinkingLevel && ctx.thinkingLevel !== selection.thinkingLevel) {
			pi.setThinkingLevel(selection.thinkingLevel as Parameters<ExtensionAPI['setThinkingLevel']>[0]);
		}
	};

	pi.on('session_shutdown', async () => {
		workerStatusCtx = undefined;
		workerPane.close();
		transcriptPanes.close();
		workerTool.cancel();
		workerTool.monitor.clear();
		await configWrite;
	});
	pi.on('session_start', async (event, ctx) => {
		finishUp = undefined;
		finishUpAbort = false;
		recordingDeferred = false;
		workerStatusCtx = ctx;
		workerSkills = [];
		workerPane.close();
		transcriptPanes.close();
		workerTool.cancel();
		const parentFile = ctx.sessionManager.getSessionFile();
		workerTool.monitor.clear(parentFile ? new WorkerArchive(join(getAgentDir(), AUTO_TODO_DIR, 'workers'),
			parentFile, ctx.sessionManager.getSessionId(), message => ctx.ui.notify(message, 'warning')) : undefined);
		state = undefined;
		confirmedGoal = undefined;
		displayGoalDraft(ctx);
		taskCount = undefined;
		goalState = undefined;
		freshIterationPending = false;
		deferredFreshIteration = undefined;
		dndOverride = undefined;
		autoOverride = undefined;
		turnStartedOverBudget = false;
		lastCtx = undefined;
		loopEscapePending = false;
		selfEscapeAbort = false;
		loopPoliceAbort = false;
		loopPoliceEvent = undefined;
		lastAssistantStopReason = undefined;
		runSawWorkToolCall = false;
		runWorkToolCallCount = 0;
		runSawAssistantMessage = true;
		runAbortedByUser = false;
		runSignal = undefined;
		config = defaultConfig();
		// Even agent-directory files and saved sessions can be model-written.
		// Only the live config UI can authorize workers in this session.
		workers = baseWorkers;
		workerModelStore = {};
		configStore = {};
		configOverrides = {};
		sessionConfig = {};
		legacyProjectConfig = undefined;
		legacyBase = defaultConfig();
		configBranch = gitBranch(ctx.cwd);
		let hasSessionConfig = false;
		let usedScopedSettings = false;
		// Only the last state entry matters: remember it and normalize once
		// after the walk. Legacy entries carry full-text backlog snapshots that
		// normalization rebuilds into the compact form — normalizing every entry
		// would re-parse the whole backlog history for nothing.
		standaloneLaunches = 0;
		let lastStateData: unknown;
		let savedDraft: GoalDraft | undefined;
		for (const entry of ctx.sessionManager.getBranch()) {
			if (entry.type !== 'custom') continue;
			if (entry.customType === DRAFT_TYPE) {
				const draft = entry.data as Partial<GoalDraft> | null;
				savedDraft = typeof draft?.body === 'string' && draft.body.trim() && typeof draft.returnedToChat === 'boolean'
					? { body: draft.body, returnedToChat: draft.returnedToChat } : undefined;
			}
			if (entry.customType === CONFIG_TYPE) {
				if (isPlainObject(entry.data) && entry.data.usesScopedSettings === true) usedScopedSettings = hasSessionConfig = true;
				const savedConfig = normalizeConfig(entry.data);
				if (savedConfig) {
					config = savedConfig;
					hasSessionConfig = true;
				}
			}
			if (entry.customType === DND_OVERRIDE_TYPE) dndOverride = typeof entry.data === 'boolean' ? entry.data : undefined;
			if (entry.customType === AUTO_OVERRIDE_TYPE) autoOverride = isAutoMode(entry.data) ? entry.data : undefined;
			if (entry.customType === STANDALONE_LAUNCHES_TYPE && typeof entry.data === 'number' && Number.isSafeInteger(entry.data)) {
				standaloneLaunches = Math.max(standaloneLaunches, entry.data);
			}
			if (entry.customType === STATE_TYPE && isRalphState(entry.data)) {
				lastStateData = entry.data;
			}
		}
		if (lastStateData !== undefined) {
			state = normalizeState(lastStateData as RalphState);
		}
		// The persisted state may predate the SQLite migration: when the
		// recorded backlog path no longer exists but its format sibling does
		// (a .ralph text file migrated to .db, or vice versa), follow the
		// sibling so the loop keeps operating on the migrated backlog.
		if (state && !(await pathExists(state.todoPath))) {
			const sibling = Backlog.formatSibling(state.todoPath);
			if (sibling !== state.todoPath && (await pathExists(sibling))) {
				state = { ...state, todoPath: sibling };
			}
		}
		if (savedDraft) {
			try {
				if (!blocksGoalDraft(goalStatus(draftBacklog(autoTodoPath(ctx))))) displayGoalDraft(ctx, savedDraft);
			} catch {
				ctx.ui.notify('Could not check the session backlog to restore the Ralph draft.', 'warning');
			}
		}
		// A rollover continuation restores the old session's model and
		// reasoning level (captured by the rollover in the carried state).
		// "new" only: the host re-issues session_start after the rollover's
		// setup; a later resume restores the selection from the branch
		// itself (the session then has messages), and a user model change
		// made since must not be clobbered.
		if (event.reason === 'new' && state?.continuedFrom) await restoreContinuedSelection(ctx);
		// Sessions created before the config entry retain their last active setting.
		if (state && !hasSessionConfig) {
			config = {
				...defaultConfig(),
				maxStalledIterations: state.maxStalledIterations ?? 0,
				contextThresholds: { [DEFAULT_MODEL_CONFIG_KEY]: state.contextThreshold },
				dndMode: state.dndMode,
				maxIterations: state.maxIterations,
				checkpointCapChars: state.checkpointCapChars,
				compactionMode: DEFAULT_COMPACTION_MODE,
				autoMode: DEFAULT_AUTO_MODE,
				commitPolicy: state.configuredCommitPolicy ?? state.commitPolicy,
				cycleOn: { ...DEFAULT_CYCLE_ON },
				rollover: { ...DEFAULT_ROLLOVER }
			};
		}

		// The global store (<agent dir>/ralph/config.json) keeps the settings in a
		// "defaults" section (the normal config) and a "dirs" section per directory
		// and, for git repositories, per branch — outside the project.
		// Resolution: the directory's entry, then the legacy project file (the
		// directory's own older setting), then the defaults section.
		let store: RalphConfigStore | undefined;
		const globalPath = globalConfigPath();
		await configWrite;
		try {
			store = await readConfigStore(globalPath);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			ctx.ui.notify(`Ralph configuration could not be loaded from ${globalPath}: ${message}`, 'warning');
		}
		configStore = store ?? {};
		workerModelStore = loadWorkerModelStore(ctx, store?.workerModels);
		const parsedOverrides = parseScopedConfig(store?.overrides);
		if (store?.overrides !== undefined && !parsedOverrides) ctx.ui.notify('Invalid saved Ralph overrides. Check /ralph config.', 'warning');
		configOverrides = parsedOverrides ?? {};
		const savedConfig = store ? normalizeConfig(directoryConfigFor(store, ctx.cwd, configBranch)) : undefined;
		// Legacy: the project file predates the global store. It is read but never
		// updated, so point the user at it either way — in use (it shadows the
		// defaults section) or ignored (a store entry wins), it can go away.
		const legacyPath = projectConfigPath(ctx.cwd);
		if (savedConfig) {
			try {
				await access(legacyPath);
				ctx.ui.notify(
					`A legacy Ralph config exists at ${legacyPath} but is ignored while the global store has a setting for this directory — you can delete the file.`,
					'warning'
				);
			} catch {
				// No legacy file: nothing to point out.
			}
		} else {
			try {
				const legacy: unknown = JSON.parse(await readFile(legacyPath, 'utf8'));
				if (normalizeConfig(legacy)) {
					legacyProjectConfig = legacy;
					ctx.ui.notify(
						`Found a legacy Ralph config at ${legacyPath} — it is only read, never updated. Re-save your settings with /ralph config (global store: ${globalPath}), then delete the file.`,
						'warning'
					);
				}
			} catch (error) {
				if (!(error instanceof Error) || !('code' in error) || error.code !== 'ENOENT') {
					const message = error instanceof Error ? error.message : String(error);
					ctx.ui.notify(`Ralph configuration could not be loaded from ${legacyPath}: ${message}`, 'warning');
				}
			}
		}
		const legacyFormat = savedConfig ?? normalizeConfig(legacyProjectConfig) ?? normalizeConfig(store?.defaults);
		// Preserve the compatibility defaults of old profiles without turning
		// absent fields into stored Directory overrides.
		legacyBase = legacyFormat ? { ...defaultConfig(), commitPolicy: 'task', cycleOn: { ...LEGACY_CYCLE_ON }, maxStalledIterations: 0 } : config;
		const scopes = profileStack(ctx);
		config = resolvedLoop(scopes);
		workers = resolvedWorkers(scopes);
		if (usedScopedSettings || savedConfig || legacyProjectConfig || store?.defaults || store?.overrides) {
			if (state?.enabled) {
				state = {
					...state,
					dndMode: effectiveDndMode(),
					maxIterations: config.maxIterations,
					checkpointCapChars: config.checkpointCapChars,
					contextThreshold: contextThresholdFor(config, ctx),
					...(usedScopedSettings ? {
						maxStalledIterations: config.maxStalledIterations,
						cycleOn: config.cycleOn[state.mode],
						commitPolicy: state.configuredCommitPolicy === undefined ? config.commitPolicy : state.commitPolicy
					} : {})
				};
			}
		}
		if (state?.enabled) {
			if (dndOverride !== undefined) state = { ...state, dndMode: dndOverride };
			try {
				const current = Backlog.open(state.todoPath);
				// Goal mode is done when the goal is done, not when the plan is
				// exhausted: an empty plan is the planning state. Auto mode never
				// stops on an empty backlog.
				if (state.mode !== 'goal' && state.mode !== 'auto' && isBacklogFinished(current, state?.category)) {
					stopLoop(ctx, 'Ralph loop stopped because all TODO items are complete');
					return;
				}
				const counts = refreshCounts(current, countCategory(state));
				if (state.mode === 'goal' && goalState === 'claimed' && !state.blocked) {
					awaitGoalReview(ctx, `${reviewSummary(current.goal()?.receipt)}\n${current.goal()?.evidence}`);
				}
				// Re-sync the per-task counter after a reload in case the TODO moved on.
				if (state.taskNumber !== undefined && state.taskNumber !== counts.current) {
					state = { ...state, taskNumber: currentTaskNumber(counts.current), taskIteration: 1 };
				} else if (state.taskNumber === undefined) {
					state = { ...state, taskNumber: currentTaskNumber(counts.current) };
				}
			} catch {
				// The normal iteration path will surface a readable TODO error.
			}
		}
		// Auto mode arms the auto loop without a /ralph start when the session
		// already runs over its context budget (e.g. a resumed long session) —
		// the finish-up turn records todos for the next iteration, which then
		// continues from the backlog. The loop also arms on the first
		// ralph_todo add/complete; /ralph start begins it immediately.
		//
		// `pi --ralph-max-context <percent>` / `pi --ralph-cycle <task|budget>`:
		// process-lifetime overrides of the session config, applied before the
		// auto loop arms and the goal loop starts so both pick them up. Invalid
		// values are refused and the session setting stays in effect.
		if (event.reason === 'startup') {
			const contextFlag = pi.getFlag('ralph-max-context');
			if (contextFlag !== undefined) {
				const threshold = contextThresholdFromFlagValue(String(contextFlag));
				if (threshold === undefined) {
					ctx.ui.notify(`--ralph-max-context: expected a percentage between 0 and 100 (got "${String(contextFlag)}")`, 'error');
				} else {
					// Both the active model's key and the default: the per-model
					// entry wins in contextThresholdFor, so the override must
					// shadow an explicit per-model setting.
					sessionConfig[thresholdPrefix + modelConfigKey(ctx)] = contextThresholdLabel(threshold);
					sessionConfig[thresholdPrefix + DEFAULT_MODEL_CONFIG_KEY] = contextThresholdLabel(threshold);
					config = resolvedLoop(profileStack(ctx));
				}
			}
			const cycleFlag = pi.getFlag('ralph-cycle');
			if (cycleFlag !== undefined) {
				const policy = cycleOnFromFlagValue(String(cycleFlag));
				if (policy === undefined) {
					ctx.ui.notify(`--ralph-cycle: expected "task" or "budget" (got "${String(cycleFlag)}")`, 'error');
				} else {
					Object.assign(sessionConfig, { cycleOnTasks: policy, cycleOnGoal: policy, cycleOnAuto: policy });
					config = resolvedLoop(profileStack(ctx));
				}
			}
		}
		syncToolActivation(true);
		if (!state?.enabled && !goalDraft && autoModeEnabled()) {
			const fraction = contextUsageFraction(ctx);
			if (fraction !== undefined && fraction >= contextThresholdFor(config, ctx)) {
				const next = await setupAutoLoop(ctx);
				if (next) queueCycle(ctx, 'context-limit');
			}
		} else if (state?.enabled && state.cycleQueued) {
			// Recover only a cycle restored from disk. A newly armed auto
			// cycle above already sent its recording prompt.
			if (state.blocked || state.paused) {
				recordingDeferred = !!state.cycleCheckpointing;
			} else if (state.cycleCheckpointing) {
				sendRecordingPrompt(ctx);
			} else {
				// Pre-reload recording finished; cut before the next request.
				startFreshIteration(ctx);
			}
		}
		updateStatus(ctx);
		// `pi --ralph-goal <text|file>`: start the goal loop at session start
		// (the command-line form of /ralph set-goal + /ralph start --goal).
		// The flag value lives for the whole process, so a reload (or
		// resume/fork) must not re-start a stopped loop on the stale value.
		if (event.reason === 'startup' && pi.getFlag('ralph-goal') !== undefined) {
			if (state?.enabled) {
				ctx.ui.notify('A Ralph loop is already active in this session — --ralph-goal was ignored', 'warning');
				return;
			}
			const goal = await goalFromFlagValue(ctx.cwd, String(pi.getFlag('ralph-goal')));
			if (!goal.ok) {
				ctx.ui.notify(goal.message, 'error');
				return;
			}
			const outcome = await setSessionGoalForFlag(autoTodoPath(ctx), goal.goal);
			ctx.ui.notify(outcome.message, outcome.level);
			if (outcome.ok) await startLoop(ctx, { goal: true });
		}
	});

	pi.on('model_select', (_event, ctx) => {
		if (state?.enabled) {
			persistState({ ...state, contextThreshold: contextThresholdFor(config, ctx) });
		}
		updateStatus(ctx);
	});

	// Refresh the context reading while a response streams. The first streaming
	// update of a fresh iteration also ends its visible "starting" phase. A long
	// turn can cross the context budget while still running; the settle-time
	// check would only act when the turn finally ends, so steer the checkpoint
	// into the running turn as soon as the crossing is visible.
	pi.on('message_update', (_event, ctx) => {
		freshIterationPending = false;
		updateStatus(ctx);
		if (
			state?.enabled &&
			!state.blocked &&
			!state.paused &&
			!state.cycleQueued &&
			!turnStartedOverBudget
		) {
			const fraction = contextUsageFraction(ctx);
			if (fraction !== undefined && fraction >= state.contextThreshold) {
				queueCycle(ctx, 'context-limit', { midTurn: true });
			}
		} else if (!state?.enabled && autoModeEnabled() && !autoInterceptSuspended && !turnStartedOverBudget) {
			// Auto mode intercepts a plain session at its context budget: arm
			// the auto loop and steer the finish-up (todo recording) into the
			// running turn.
			const fraction = contextUsageFraction(ctx);
			if (fraction !== undefined && fraction >= contextThresholdFor(config, ctx)) {
				void armAutoLoop(ctx).then((armed) => {
					if (armed) queueCycle(ctx, 'context-limit', { midTurn: true });
				});
			}
		}
	});

	// Record the stop reason of assistant messages so the settle handler can tell
	// a finished recording turn from one the user aborted.
	let runSawAssistantMessage = true;
	// Set when the run's abort signal fires while a tool call is executing: the
	// tool ends as an error result and the run can finish without an 'aborted'
	// assistant message, so the user abort must be remembered explicitly. Only
	// the signal is trusted here — matching abort-like text in a failing tool's
	// output (file names, log lines) false-positives on clean runs.
	let runAbortedByUser = false;
	// The current run's abort signal, captured at agent_start (after the run
	// ends the session no longer exposes it). Stays aborted after Escape,
	// covering aborts that land in gaps where no message event fires (e.g.
	// between a tool result and the next LLM request).
	let runSignal: AbortSignal | undefined;
	pi.on('message_end', (event, ctx) => {
		const { message } = event;
		if (message?.role === 'assistant') {
			lastAssistantStopReason = message.stopReason;
			runSawAssistantMessage = true;
			if (workers.enabled && !loopEscapePending && !runSignal?.aborted) return workerTool.routeReads(message, ctx);
		} else if (
			(finishUp?.phase === 'resume' && message?.role === 'user') ||
			(finishUp?.phase === 'recording' && message?.role === 'custom' &&
				message.customType === RECORDING_TYPE && message.details === finishUp.id)
		) {
			finishUp = { phase: 'counting', calls: 0, limit: config.finishUpWorkToolLimit };
		} else if (finishUp?.phase === 'reminder' && message?.role === 'custom' &&
			message.customType === REMINDER_TYPE && message.details === finishUp.id) {
			finishUp = { phase: 'reminded' };
		}
	});

	// Small models can confabulate a "the user resent the Ralph instruction"
	// belief after a tool result, and pi replays the model's own thinking blocks
	// (same-model signature replay), so the confabulation re-appears in every
	// later request and reinforces itself. A system-prompt guardrail sits at the
	// top of every request for the whole run, which a one-off correction steer
	// cannot be. Keep the prefix stable unless the loop starts/stops or the
	// user explicitly changes Do Not Disturb or worker permissions.
	pi.on('before_agent_start', (event, ctx) => {
		workerSkills = event.systemPromptOptions?.skills?.filter(skill => !skill.disableModelInvocation) ?? [];
		refreshConfigBranch(ctx);
		if (!state?.enabled) return;
		if (pausedForDraft()) {
			return { systemPrompt: `${event.systemPrompt}\n\nRalph auto is paused for goal drafting. Stay in chat. Do not resume backlog work.` };
		}
		const workerGuidance = workers.enabled && workerMode(state) === 'work'
			? renderPrompt('worker-guidance', {
				phase: baselineGoalPhase(state),
				directEdits: workers.directEdits,
				parallel: workers.parallel && workers.maxAgents > 1,
				implementation: workers.directEdits && state.cycleOn !== 'task' && state.commitPolicy !== 'task'
			}) + '\n'
			: '';
		const decisionGuidance = dndOverride !== undefined
			? `The user set Do Not Disturb ${dndOverride ? 'on' : 'off'} for this session. Follow this current decision guidance over earlier iteration prompts:\n${renderPrompt('decision-note', { dndMode: state.dndMode })}`
			: state.dndMode
				? renderPrompt('decision-note', { dndMode: true })
				: 'Use ralph_request_decision if work needs a user decision.';
		return {
			systemPrompt:
				`${event.systemPrompt}\n\n` +
				'Ralph loop: the loop never re-sends its instructions; there is no periodic re-trigger. ' +
				'While the loop runs, the only new inputs are tool results and user messages (loop-injected ' +
				'ones carry the "[Automated Ralph loop instruction...]" prefix). Each user message appears in ' +
				'the context exactly once. If your earlier reasoning says an instruction was "resent" or ' +
				'"periodically re-triggered", or that the user sent the same message multiple times, that is a ' +
				'misperception — count the actual user messages before believing it. ' +
				'Continue the current task from the tool results. ' +
				'A human question during the loop is not an iteration boundary: answer it, apply any new direction, ' +
				'then resume the ongoing work in the same context. Do not finish up merely because you answered. ' +
				`Honor a user request to stop or pause. Saving a goal draft pauses auto work; stay in chat instead of continuing the task.\n` +
				(state.commitPolicy === 'manual' ? 'Manual commit policy: leave commits to the user. Do not stage, commit or push.\n' : '') +
				workerGuidance + `\n${decisionGuidance}`
		};
	});

	// Record whether the turn started already over budget so the mid-turn steer
	// cannot re-trigger immediately after a cycle whose reported usage has
	// not caught up with the fresh (filtered) context yet.
	pi.on('agent_start', (_event, ctx) => {
		lastCtx = ctx;
		selfEscapeAbort = false;
		loopPoliceAbort = false;
		loopPoliceEvent = undefined;
		lastAssistantStopReason = undefined;
		runSawWorkToolCall = false;
		runWorkToolCallCount = 0;
		runSawAssistantMessage = false;
		runAbortedByUser = false;
		finishUpAbort = false;
		runSignal = (ctx as { signal?: AbortSignal }).signal;
		turnStartedOverBudget = state ? (contextUsageFraction(ctx) ?? 0) >= state.contextThreshold : false;
	});

	// Remember a user abort that lands while a tool call is running. The tool
	// ends as an error result and the run can settle without an 'aborted'
	// assistant message, which the settle-time check alone would miss. The run's
	// abort signal is the only trustworthy indicator: a failing tool whose output
	// merely *contains* "abort" (file names, test names, log lines) is not an
	// Escape, so the result text is deliberately not inspected.
	pi.on('tool_execution_end', (event, ctx) => {
		if (workerTool.ownsCall((event as { parentToolCallId?: string }).parentToolCallId)) return;
		const toolName = (event as { toolName?: string }).toolName;
		if (toolName && toolName !== DELEGATE && !RALPH_TOOL_NAMES.includes(toolName)) {
			// A model-only tool isn't in the codemode sandbox. A failed
			// lookup has no nested tool event, just a script diagnostic. Don't
			// reward it with a continuation. Real parent calls count in their
			// own right; the script still consumes the watchdog allowance.
			const failedWorkerLookup = workers.enabled && toolName === 'codemode' && event.isError &&
				!event.result?.usage && Array.isArray(event.result?.details?.calls) &&
				event.result.details.calls.every((call: { name: string }) => RALPH_TOOL_NAMES.includes(call.name)) &&
				Array.isArray(event.result.content) && event.result.content.some((part: { text?: string }) =>
					part.text?.includes(`TypeError: tools.${DELEGATE} does not exist.`));
			if (!failedWorkerLookup) runSawWorkToolCall = true;
			runWorkToolCallCount++;
			// Finish-up watchdog: the model must stop working once the
			// recording prompt is delivered. Work calls within the allowance
			// are fine (commit, status checks); the exhausted allowance sends
			// one reminder steer, and one further work tool call after the
			// reminder aborts the run so the settle starts the recording turn
			// fresh — the finish-up must not depend on the stuck model's
			// cooperation. An already-aborted run (user Escape or our own
			// abort) is left alone: the settle handles it.
			if (
				(finishUp?.phase === 'counting' || finishUp?.phase === 'reminded') &&
				state?.enabled &&
				!state.paused &&
				state.cycleQueued &&
				state.cycleCheckpointing &&
				!runSignal?.aborted
			) {
				if (finishUp.phase === 'counting') {
					const count = ++finishUp.calls;
					if (count >= finishUp.limit) {
						finishUp = { phase: 'reminder', id: crypto.randomUUID() };
						sendInstruction(automatedPrefix() + renderPrompt('finish-up-reminder', {
							manual: state.commitPolicy === 'manual', count
						}), 'steer', REMINDER_TYPE, finishUp.id);
						ctx.ui.notify(
							'Ralph: the model is still working after the finish-up instruction — queued a reminder to stop and record the state',
							'info'
						);
					}
				} else {
					// The reminder did not stop it: enforce. The abort
					// suppresses pi's queued continuations (user-Escape
					// semantics), so the recording prompt is not re-queued
					// here — the settle delivers it.
					finishUp = undefined;
					finishUpAbort = true;
					ctx.abort();
					ctx.ui.notify(
						'Ralph: the model ignored the finish-up reminder — aborting the turn and recording progress in a fresh recording turn',
						'warning'
					);
				}
			}
		}
		if ((ctx as { signal?: AbortSignal }).signal?.aborted) {
			runAbortedByUser = true;
		}
	});

	// Loop escape hatch for the optional pi-loop-police extension: when it
	// detects a reasoning loop, instruct the model to request a fresh Ralph
	// iteration — the context cut is the strongest reset for a stuck model.
	// loop-police already sends its own recovery message (triggerTurn) on the
	// same detection, so this instruction joins that turn; no ctx is needed.
	// Only reasoning-loop events act here (see LOOP_POLICE_REASONING_EVENTS),
	// and never while a cycle is already pending or the loop is stopping.
	// With no loop active yet, a reasoning loop in auto mode arms the auto
	// loop instead: the fresh iteration's context cut is the escape, and the
	// steered recording prompt joins loop-police's recovery turn the same way
	// (the steer survives the aborted run and is delivered at the next LLM
	// call). An explicit /ralph stop of the auto loop still wins
	// (autoInterceptSuspended), like the context-budget intercept.
	pi.events.on('loop-police:detection', (data) => {
		const event = (data as { event?: string } | null | undefined)?.event;
		// Stream-loop detections abort the run themselves: mark the abort so
		// the settle starts the recovery turn instead of pausing the loop on
		// what looks like a user Escape. Remember the event: the settle renders
		// the recovery prompt from it.
		if (event && LOOP_POLICE_STREAM_EVENTS.has(event)) {
			loopPoliceAbort = true;
			loopPoliceEvent = event;
		}
		if (!event || !LOOP_POLICE_REASONING_EVENTS.has(event)) return;
		if (state?.enabled) {
			if (state.cycleQueued || state.stopRequested || state.paused || state.blocked) return;
			const ctx = lastCtx;
			if (loopEscapePending && ctx) {
				// The previous intercept was ignored and the model is looping
				// again: enforce the escape — abort the stuck run and queue the
				// cycle ourselves, so the context cut no longer depends on the
				// stuck model's cooperation. The recording prompt is NOT queued
				// with the cycle: ctx.abort() marks the run abort-requested
				// (user-Escape semantics) and pi drops queued continuations after
				// such a run settles, so the settle handler delivers the prompt
				// instead (session 01a0c400: the followUp was queued here, never
				// delivered, and the loop sat dead with a queued cycle).
				loopEscapePending = false;
				selfEscapeAbort = true;
				ctx.abort();
				ctx.ui.notify('Ralph: the model ignored the loop-escape instruction — aborting the stuck turn and cutting to a fresh iteration', 'warning');
				queueCycle(ctx, 'loop-escape', { record: false });
				if (ctx.isIdle()) {
					// No run was active to abort, so no settle will come to
					// deliver the recording prompt — start the recording turn
					// now.
					selfEscapeAbort = false;
					sendRecordingPrompt(ctx);
				}
				return;
			}
			loopEscapePending = true;
			workToolCallsAtEscape = runWorkToolCallCount;
			if (LOOP_POLICE_STREAM_EVENTS.has(event)) {
				// The run is being aborted: a steer now would join the dying run
				// and be dropped (pi ends the run on an aborted stop without
				// draining the steering queue). The settle starts the recovery
				// turn and delivers the nudge there.
				return;
			}
			sendInstruction(`${automatedPrefix()}${renderPrompt('cycle-on-loop', { event })}`, 'steer');
			return;
		}
		const ctx = lastCtx;
		if (!autoModeEnabled() || autoInterceptSuspended || !ctx) return;
		void armAutoLoop(ctx).then((armed) => {
			if (armed) queueCycle(ctx, 'loop-escape', { midTurn: true });
		});
	});

	pi.on('context', (event) => {
		// The marker remains in the session as an audit boundary. Filter it and all
		// prior NON-SYSTEM messages from every subsequent model request, so every
		// fresh Ralph iteration has a genuinely clean model context without
		// replacing sessions. System messages must survive the cut: since pi 0.86
		// the request's tools are declared as transcript deltas on system messages
		// (toolsAdded/toolsRemoved), and the provider replays them to rebuild the
		// request's tool list. Dropping the pre-boundary declarations leaves the
		// fresh iteration with no tools at all — declareToolChanges sees no delta
		// (it diffs against the full transcript, which still declares them) and
		// never re-declares (session 01a0c39d: the model stopped every fresh
		// iteration without a single tool call). Prompt-section patches on system
		// messages are harmless to keep: they replay idempotently.
		const boundaryIndex = event.messages.findLastIndex(
			(message) => message.role === 'custom' && message.customType === CONTEXT_BOUNDARY_TYPE
		);
		if (boundaryIndex >= 0)
			return {
				messages: [
					...event.messages.slice(0, boundaryIndex + 1).filter((message) => message.role === 'system'),
					...event.messages.slice(boundaryIndex + 1)
				]
			};
	});

	// Ralph-provided compaction: when a cycle is in flight, supply the
	// compaction result ourselves — pi records the entry, re-renders the TUI
	// from the cut point, and makes NO LLM call. User-initiated and automatic
	// compactions (no pending cycle) fall through to pi's default behaviour.
	pi.on('session_before_compact', (event) => {
		if (!pendingRalphCompaction) return;
		const { summary, anchorId } = pendingRalphCompaction;
		pendingRalphCompaction = undefined;
		return {
			compaction: {
				summary,
				firstKeptEntryId: anchorId ?? event.preparation.firstKeptEntryId,
				tokensBefore: event.preparation.tokensBefore,
				details: { source: COMPACTION_SOURCE }
			}
		};
	});

	// Shared by /ralph resume and ordinary input to the paused loop. A pending
	// cycle resumes its recording/cut rather than silently skipping that work.
	const resumePausedLoop = (ctx: ExtensionContext, note?: string, streaming?: 'steer' | 'followUp'): string | undefined => {
		if (!state?.enabled || !state.paused || state.blocked) return;
		persistState({ ...state, paused: false, draftPaused: false, stallPaused: false,
			progress: state.stallPaused && state.progress ? { ...state.progress, streak: 0 } : state.progress });
		updateStatus(ctx);
		if (deferredFreshIteration) {
			const finish = deferredFreshIteration;
			deferredFreshIteration = undefined;
			finish(note);
			return;
		}
		if (state.cycleQueued) {
			if (!state.cycleCheckpointing) {
				startFreshIteration(ctx, note);
				return;
			}
			if (streaming) {
				// Don't prefix editable type-ahead with the recording prompt.
				if (recordingDeferred || !finishUp) sendRecordingPrompt(ctx, { midTurn: streaming === 'steer' });
				return;
			}
			// Idle resume starts a user turn. Wait for its delivery too.
			recordingDeferred = false;
			finishUp = { phase: 'resume' };
			const prompt = recordingPromptFor(state, taskCount?.total ?? 0);
			return note ? `${prompt}\n\n${renderPrompt('recording-extra-info', { extraInfo: note })}` : prompt;
		}
		return note
			? resumeWithExtraInfoPrompt(note)
			: `${automatedPrefix()}The user resumed Ralph. Continue the current iteration from where it paused.`;
	};

	pi.on('input', (event, ctx) => {
		if (!state?.enabled || event.source === 'extension') return;

		if (state.blocked) {
			if (state.mode === 'goal' && goalState === 'claimed') {
				return {
					action: 'transform',
					text: `Ralph is paused for goal review:\n${state.blockedItem ?? 'Approve completion of the goal?'}\n\nThe user replied:\n${event.text}\n\nOnly the user can accept the goal with /ralph approve. If they want changes, call ralph_goal with action "withdraw" and a note describing what is missing, then resume work. Otherwise answer any questions about the claim and remind the user how to approve. Do not resume implementation while the claim is pending.`
				};
			}
			const question = state.blockedItem ?? 'the pending Ralph decision';
			const followUp = state.dndMode
				? 'If the reply is insufficient, explain what is missing and leave the original decision pending. Do not submit a new decision request in Do Not Disturb.'
				: 'If more information or a different choice is needed, explain the exact remaining question and call ralph_request_decision again.';
			return {
				action: 'transform',
				text: `Ralph is paused in this session pending this decision:\n${question}\n\nThe user replied:\n${event.text}\n\nWork with the user to make the decision precise. Do not resume implementation yet. ${followUp} Once the answer is sufficient, then call ralph_resolve_decision with a concise resolution. A rejection is also a sufficient answer: if the user rejects the proposal, call ralph_resolve_decision with a resolution recording the rejection and the agreed follow-up — do not start implementation before resolving, and do not leave the decision pending. That tool unblocks the session, after which continue the previously blocked work.`
			};
		}

		if (pausedForDraft()) return;
		// A typed message resumes a paused loop: the user's text is extra info
		// for the loop, not a side conversation. Extension commands (e.g.
		// /ralph stop) never reach this handler.
		if (state.paused) {
			const queuedRecording = event.streamingBehavior && state.cycleCheckpointing;
			const text = resumePausedLoop(ctx, event.text, event.streamingBehavior);
			if (queuedRecording) return; // Pi queues the original text and images.
			return text === undefined ? { action: 'handled' } : { action: 'transform', text };
		}
		if (!state.cycleQueued && !state.stopRequested) humanInputSinceSettle = true;
	});

	pi.on('agent_settled', async (_event, ctx) => {
		// Consume even on abort/block/stop: old input must not grant a later
		// run another continuation. Extension-injected nudges never re-arm it.
		const hadHumanInput = humanInputSinceSettle;
		humanInputSinceSettle = false;
		freshIterationPending = false;
		const proposal = confirmedGoal;
		confirmedGoal = undefined;
		// The context budget must be checked BEFORE the blocked/aborted/paused
		// early returns below: those guards exist so a settle never STARTS a
		// new turn, but queueing a cycle is durable state only — the recording
		// prompt is deferred (record: false) and delivered where it is safe
		// (ralph_resolve_decision when the block lifts, the resume input
		// handler when paused). Without this, a threshold crossed while
		// blocked, or on a run the user Escapes, is invisible to every trigger
		// (session 01a1bfcf: the goal loop crossed 70% inside a blocked
		// decision window, and both over-budget runs were Escaped, so the
		// context ran to 97% with no automated finish-up). A normal (unblocked,
		// unpaused, clean-settle) run keeps the ordering below, where a
		// completed-task/plan boundary must win over the proactive threshold.
		const overBudget =
			state?.enabled &&
			!state.stopRequested &&
			!state.cycleQueued &&
			(contextUsageFraction(ctx) ?? 0) >= state.contextThreshold;
		if (state?.blocked) {
			if (overBudget) {
				queueCycle(ctx, 'context-limit', { record: false });
				ctx.ui.notify('Ralph: context is over budget — the finish-up cycle is queued and runs when the decision is resolved.', 'info');
			}
			// Our own finish-up enforcement abort (the model ignored the
			// reminder): the recording prompt was lost with the aborted run.
			// The blocked window defers it — mark it deferred so
			// ralph_resolve_decision steers it in when the block lifts, instead
			// of dropping it here and sitting dead with a queued cycle and a
			// pending decision (session 01a26c0c: the enforcement abort landed
			// while the model worked without resolving the open decision).
			if (finishUpAbort) {
				finishUpAbort = false;
				recordingDeferred = true;
			}
			return;
		}
		// An aborted run means the user pressed Escape: pause the loop
		// immediately, always — even mid-cycle. Continuing (re-sending the
		// recording prompt, queueing a cycle, or starting a fresh iteration)
		// would begin a new turn the user just tried to end. The runSignal /
		// runSawAssistantMessage / runAbortedByUser guards catch aborts that land
		// in gaps where no 'aborted' assistant message is produced (before the
		// first token, while a tool call is running, between tool result and the
		// next LLM request).
		const userAborted =
			lastAssistantStopReason === 'aborted' || runAbortedByUser || !runSawAssistantMessage || runSignal?.aborted === true;
		// A confirmed switch takes precedence over auto continuations, but
		// never over a stop, pause or handoff that changed the reviewed state.
		if (proposal && state === proposal.source && !loopEscapePending && !userAborted &&
			lastAssistantStopReason !== 'error' && lastAssistantStopReason !== 'length') {
			if (!('aborted' in _event && _event.aborted)) {
				await withBacklogLock(proposal.todoPath, () => startLoop(ctx, { goal: true }, proposal));
			}
			return;
		}
		if (!state?.enabled) {
			if (userAborted || lastAssistantStopReason === 'error' || lastAssistantStopReason === 'length') workerTool.cancel();
			if (proposal) return;
			// Auto mode intercepts a plain session at its context budget: arm
			// the auto loop and run the finish-up (todo recording) cycle.
			// An aborted run never arms — the user just tried to end the turn.
			if (autoModeEnabled() && !autoInterceptSuspended && !userAborted) {
				const fraction = contextUsageFraction(ctx);
				if (fraction !== undefined && fraction >= contextThresholdFor(config, ctx)) {
					const armed = await armAutoLoop(ctx);
					if (armed) queueCycle(ctx, 'context-limit');
				}
			}
			return;
		}
		// A paused loop stays paused: settles must not queue cycles or fresh
		// iterations (a typed message resumes the loop before its turn runs) —
		// except a queued finish-up, which is durable state only: the resume
		// input handler re-runs the recording turn with the user's extra info.
		if (state.paused) {
			if (state.stopRequested) {
				stopLoop(ctx, 'Ralph loop stopped');
			} else if (overBudget && !pausedForDraft()) {
				queueCycle(ctx, 'context-limit', { record: false });
				ctx.ui.notify('Ralph: context is over budget — the finish-up cycle is queued and runs when you resume.', 'info');
			}
			return;
		}
		if (userAborted) {
			if (loopPoliceAbort) {
				// loop-police truncated a looping stream and aborted the run
				// itself — not a user Escape. Its triggerTurn recovery message
				// was steered into the dying run and never delivered (pi ends
				// the run on an aborted stop without draining the steering
				// queue, and the abort suppresses agent.continue()), so ralph
				// starts the recovery turn itself — the session is idle at
				// settle, so the prompt starts a fresh run; loop-police's
				// leftover steer is drained into it, so the model still sees the
				// advice. Keep the pending escape so the fallback queues the
				// cycle if the model does not comply in the recovery turn.
				loopPoliceAbort = false;
				const event = loopPoliceEvent;
				loopPoliceEvent = undefined;
				if (state?.cycleQueued && state.cycleCheckpointing) {
					// A cycle is already in flight (e.g. armed auto mode) and its
					// recording prompt was lost with the abort: re-deliver it.
					sendRecordingPrompt(ctx);
				} else if (event && LOOP_POLICE_REASONING_EVENTS.has(event)) {
					sendInstruction(`${automatedPrefix()}${renderPrompt('cycle-on-loop', { event })}`, 'followUp');
				} else {
					sendInstruction(`${automatedPrefix()}${renderPrompt('loop-police-recovery', {})}`, 'followUp');
				}
				return;
			}
			// The user took the wheel: the intercept's chance to self-correct is
			// void, so the pending escape is dropped — a renewed detection re-arms
			// it instead of firing a cut right after a manual resume.
			loopEscapePending = false;
			if (selfEscapeAbort) {
				// Our own enforcement abort, not a user Escape: the escape cycle
				// is already queued. The abort suppresses pi's queued
				// continuations, so the recording prompt (deliberately not queued
				// with the abort) is delivered here — the session is idle at
				// settle, so it starts the recording turn.
				selfEscapeAbort = false;
				sendRecordingPrompt(ctx);
				return;
			}
			// Our own finish-up enforcement abort, not a user Escape: the
			// recording prompt was lost with the aborted run, so deliver it
			// here — the session is idle at settle, so it starts the
			// recording turn.
			if (finishUpAbort) {
				finishUpAbort = false;
				if (state.cycleQueued && state.cycleCheckpointing) {
					sendRecordingPrompt(ctx);
					return;
				}
				// No cycle pending (e.g. a stop landed meanwhile): fall
				// through to the normal abort handling.
			}
			if (state.stopRequested) {
				stopLoop(ctx, 'Ralph loop stopped after the current iteration');
			} else {
				// An over-budget context must not keep growing on resume: queue
				// the finish-up (durable state, no prompt — an abort suppresses
				// queued followUps). The resume input handler re-runs the
				// recording turn with the user's extra info.
				if (overBudget) {
					queueCycle(ctx, 'context-limit', { record: false });
					ctx.ui.notify('Ralph: context is over budget — the finish-up cycle is queued and runs when you resume.', 'info');
				}
				pauseLoop(ctx, 'Ralph loop paused (Escape) — type a message to resume it with extra info');
			}
			return;
		}
		// A turn that ended in a model/provider error (e.g. "503 no available
		// server", "429 rate limit") must not trigger any of the settle actions
		// below — every one of them starts a new run that will hit the same
		// error, so the loop spins: the errored run settles, the continue nudge
		// (or a queued cycle) starts the next run, it errors, settle, repeat
		// (session 01a21370: a down provider re-injected "continue the loop"
		// after every errored turn until the user Escaped). Pause like an abort:
		// the user inspects and resumes with a typed message, which re-runs the
		// loop from where it stopped (a queued cycle resumes via
		// resumePausedLoop).
		if (lastAssistantStopReason === 'error') {
			if (state.stopRequested) {
				stopLoop(ctx, 'Ralph loop stopped after the current iteration');
			} else {
				// An over-budget context must not keep growing on resume: queue
				// the finish-up (durable state, no prompt). The resume input
				// handler re-runs the recording turn with the user's extra info.
				if (overBudget) {
					queueCycle(ctx, 'context-limit', { record: false });
					ctx.ui.notify('Ralph: context is over budget — the finish-up cycle is queued and runs when you resume.', 'info');
				}
				pauseLoop(ctx, 'Ralph loop paused after a model error — inspect the last turn, then type a message to resume');
			}
			return;
		}
		if (lastAssistantStopReason === 'length') workerTool.cancel();
		// Loop-escape fallback: the intercept instructed the model to call
		// ralph_cycle, but a looping model sometimes ignores it — if the turn
		// settles without a queued cycle, queue the escape cycle ourselves.
		// The model-requested cycle (with its stuck-pattern note) always wins
		// when the model did comply; a requested stop still ends the loop.
		// A disputed detection is accepted when the model backed it with
		// progress: work tool calls after the detection mean it was not stuck
		// (the intercept explicitly allows the dispute). A renewed detection
		// while it is still not progressing enforces the escape, so accepting
		// a dispute cannot spin the loop without work.
		if (loopEscapePending) {
			loopEscapePending = false;
			if (!state.cycleQueued && !state.stopRequested) {
				if (runWorkToolCallCount > workToolCallsAtEscape) {
					ctx.ui.notify('Ralph: loop detection disputed — the model made progress since the detection; letting it continue', 'info');
				} else {
					queueCycle(ctx, 'loop-escape');
					return;
				}
			}
		}
	if (state.cycleQueued) {
			// The recording turn the finish-up watchdog was guarding has
			// settled (or the cycle is consumed by another path): disarm it.
			// The allowance belongs to the delivered recording prompt, not to
			// the loop — a recording turn that only made ralph tool calls
			// never consumes it, and a stale allowance would remind and then
			// abort a later run in which no finish-up instruction was ever
			// delivered (session 01a26c0c: a phantom "6 work tool calls"
			// reminder, then the enforcement abort of a legitimate
			// `git status` eleven minutes into the next task).
			// Dequeue without abort clears the agent's custom queue as well.
			// A clean settle then owes a recording turn, not a context cut.
			if (finishUp?.phase === 'recording') recordingDeferred = true;
			finishUp = undefined;
			finishUpAbort = false;
			// The progress-recording turn (context checkpoint or completion record)
			// is an intentionally separate, docs-only turn. Once it settles, start
			// the fresh iteration from that durable state rather than compacting or
			// retaining the old conversation — unless a stop was requested, in which
			// case the recorded progress is the last thing the loop does. Without
			// this check a stop requested while a cycle was pending would be
			// ignored: the fresh iteration would carry stopRequested over and the
			// loop would auto-cycle forever.
			if (state.cycleCheckpointing) {
				// The recording prompt was deferred (record: false) and this
				// turn's unblock did not deliver it — a goal-claim review
				// withdrawn in a work turn: the loop runs on over budget.
				// Re-deliver the prompt (the session is idle at settle) so the
				// finish-up turn runs; consuming the cycle here would cut the
				// context without the recording.
				if (recordingDeferred) {
					sendRecordingPrompt(ctx);
					return;
				}
				if (state.checkpointHandoff && !state.stopRequested) {
					try {
						const saved = Backlog.open(state.todoPath);
						const task = activeTask(state, saved);
						const goal = state.mode === 'goal' && !goalPhaseChanged(state.baseline, saved, state.category)
							&& baselineGoalPhase(state) !== 'execution' ? saved.goal() : undefined;
						const target = task ?? goal;
						if (target && (!target.checkpoint?.trim() || target.checkpointIteration !== state.iteration ||
							state.checkpointKey !== evidenceKey(task ? String(task.id) : 'goal', target.checkpoint))) {
							if (!state.handoffRetried) {
								persistState({ ...state, handoffRetried: true });
								sendRecordingPrompt(ctx);
								return;
							}
							pauseLoop(ctx, 'Ralph paused: no current checkpoint saved. Resume to retry without cutting context.');
							return;
						}
					} catch (error) {
						pauseLoop(ctx, `Cannot verify Ralph checkpoint; context retained: ${error}`);
						return;
					}
				}
				if (state.stopRequested) {
					stopLoop(ctx, 'Ralph loop stopped after recording progress');
				} else if (state.reloadRequested) {
					// Model-requested reload: the recording turn has run, but the
					// fresh iteration must start on the RELOADED code with the cut
					// context — reloading now would pay the finished iteration's
					// long context with a cold prefix. Persist the durable
					// "recording done, iteration pending" marker (cycleQueued
					// without cycleCheckpointing) and dispatch the reload command
					// (the session is idle at settle, so it runs now): the reloaded
					// instance's session_start continues the cycle (compaction +
					// fresh iteration) on the new code. Treat the reload as terminal:
					// this instance is stale after it.
					persistState({ ...state, cycleCheckpointing: false });
					await pi.sendUserMessage('/ralph --cycle-reload', { expandPromptTemplates: true });
				} else {
					persistState({ ...state, cycleCheckpointing: false });
					startFreshIteration(ctx);
				}
			} else {
				// "Iteration pending" without a checkpoint: the reload dispatch was
				// a no-op (e.g. a bare SDK session without a bound reload action)
				// and no reloaded session_start will continue the cycle —
				// continue it on the current code instead of stalling.
				startFreshIteration(ctx);
			}
			return;
		}
		if (state.stopRequested) {
			// Stopping still honors the current iteration's cycle boundary:
			// a just-completed task gets its completion record + local commit, and
			// an over-budget context gets a durable checkpoint, before the loop
			// ends. Otherwise progress would be lost with the old conversation.
			try {
				const current = Backlog.open(state.todoPath);
				refreshCounts(current, countCategory(state));
				// Goal mode is done when the goal is done, not when the plan is
				// exhausted: an empty plan is the planning state. Auto mode never
				// stops on an empty backlog.
				if (state.mode !== 'goal' && state.mode !== 'auto' && isBacklogFinished(current, state?.category)) {
					stopLoop(ctx, 'Ralph loop stopped because all TODO items are complete');
					return;
				}
				if (state.cycleOn === 'task' && hasCompletedTodoItem(state.baseline, current, countCategory(state))) {
					queueCycle(ctx, 'completed-task', { currentBacklog: current });
					return;
				}
				const goal = goalCycleFacts(state, current);
				if (state.cycleOn === 'task' && goal.planGrew) {
					queueCycle(ctx, 'plan-updated');
					return;
				}
				if (state.cycleOn === 'budget' && goal.phaseChanged) {
					queueCycle(ctx, 'phase-changed');
					return;
				}
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				ctx.ui.notify(`Ralph loop could not read ${state.todoPath}: ${message}`, 'error');
				return;
			}
			const contextFraction = contextUsageFraction(ctx);
			if (contextFraction !== undefined && contextFraction >= state.contextThreshold) {
				queueCycle(ctx, 'context-limit');
				return;
			}
			stopLoop(ctx, 'Ralph loop stopped after the current iteration');
			return;
		}

		try {
			const current = Backlog.open(state.todoPath);
			refreshCounts(current, countCategory(state));
			// Re-render with the fresh count: a turn can complete several tasks
			// (auto mode works task after task), so the bar must not stay stale.
			updateStatus(ctx);
			// Goal mode is done when the goal is done, not when the plan is
			// exhausted: an empty plan is the planning state. Auto mode never
			// stops on an empty backlog.
			if (state.mode !== 'goal' && state.mode !== 'auto' && isBacklogFinished(current, state?.category)) {
				stopLoop(ctx, 'Ralph loop stopped because all TODO items are complete');
				return;
			}
			// Goal mode: the loop ends when the goal is done in the file.
			if (state.mode === 'goal' && goalStatus(current) === 'done') {
				stopLoop(ctx, 'Ralph goal loop stopped because the goal is complete');
				return;
			}

			const scope = countCategory(state);
			const consumed = new Set([...(state.baseline.doneIds ?? []), ...(state.nudgedIds ?? [])]);
			const tasks = current.listTasks(scope);
			const fresh = tasks.filter(t => t.done && !consumed.has(t.id)).map(t => t.id);
			const goal = goalCycleFacts(state, current);
			const cleanStop = !lastAssistantStopReason || lastAssistantStopReason === 'stop';
			const action = cycleAction({
				policy: state.cycleOn,
				completed: hasCompletedTodoItem(state.baseline, current, scope),
				planGrew: goal.planGrew,
				phaseChanged: goal.phaseChanged,
				overBudget: (contextUsageFraction(ctx) ?? 0) >= state.contextThreshold,
				openWork: openWorkTaskCount(current, scope) > 0,
				freshCompletion: fresh.length > 0 && cleanStop,
				freshPlan: goal.initialPlan && cleanStop,
				stopping: state.stopRequested
			});
			if (action === 'continue') {
				// Consume the plan/completion credit before dispatch, including on reload.
				// Advance only the phase and open set: keep same-run completions and
				// the initial plan as evidence for the eventual handoff.
				const plan = goal.initialPlan ? tasks.filter(t => !t.done) : undefined;
				persistState({
					...state,
					baseline: plan ? { ...state.baseline, phase: 'execution', openIds: plan.map(t => t.id) } : state.baseline,
					pendingFindings: plan && state.maxStalledIterations
						? [...(state.pendingFindings ?? []), ...plan.map(t => evidenceKey('plan', JSON.stringify([t.title, t.body])))]
						: state.pendingFindings,
					nudgedIds: [...(state.nudgedIds ?? []), ...fresh],
					continuationPending: true
				});
				sendInstruction(`${automatedPrefix()}${renderPrompt('continue-loop', {})}`, 'followUp');
				return;
			}
			if (action) {
				queueCycle(ctx, action, { currentBacklog: current });
				return;
			}
			if (state.continuationPending) {
				persistState({ ...state, continuationPending: false });
				if (!runSawWorkToolCall && !hadHumanInput && lastAssistantStopReason === 'stop') {
					pauseLoop(ctx, 'Ralph paused: continuation made no progress. ' + nextTaskPreview(current, state.mode === 'auto', scope));
					return;
				}
			}

			// Some models resume naturally after answering a human question;
			// others stop even if they used tools to research the answer. Neither
			// a clean stop nor work calls prove that the iteration ended here.
			// Real boundaries above still win; otherwise offer one continuation
			// in this context. A subsequent empty run still uses the stall guard.
			if (
				hadHumanInput &&
				lastAssistantStopReason === 'stop' &&
				(openWorkTaskCount(current, countCategory(state)) > 0 ||
					(state.mode === 'goal' && goalStatus(current) === 'open'))
			) {
				sendInstruction(`${automatedPrefix()}${renderPrompt('continue-after-input', {})}`, 'followUp');
				return;
			}

			// A clean 'stop' at the end of the iteration without a completed task:
			// goal mode under "task" (a deliberately never-completing task, e.g.
			// "re-test loop, run until stopped") or an auto loop whose task does
			// not fit in one iteration — the model commits verified work,
			// checkpoints the remainder, and stops per the iteration prompt's
			// closing step (session 01a1b08f: after each partial commit of a long
			// rollout task the loop idled until the user typed "continue"). The
			// other triggers (completion, plan growth, context budget) never fire
			// for such an iteration, so without this cycle the loop would idle.
			// Queue a cycle so the loop keeps iterating. Only a clean 'stop'
			// qualifies: an errored or truncated run is left for the user to
			// inspect.
			// A turn that made no work tool calls at all is a stall, not an
			// unfinishable task: cycling it just starts another empty iteration
			// (session 01a0c340: a confused model stopped after every iteration
			// without calling a single tool, and the loop cycled 20+ times in
			// four minutes), so stop with a clear notice instead of spinning.
			// Verified acceptable by the user in session 01a0c35a (the loop
			// stopped at the first empty execution iteration — no nudge wanted).
			if (
				lastAssistantStopReason === 'stop' &&
				openWorkTaskCount(current, countCategory(state)) > 0 &&
				(state.mode === 'goal' ? state.cycleOn === 'task' && goalStatus(current) === 'open' : state.mode === 'auto')
			) {
				if (!runSawWorkToolCall) {
					stopLoop(
						ctx,
						state.mode === 'goal'
						? 'Ralph goal loop stopped: the iteration ended without doing any work (no tool calls, no task completed, no new tasks added). The model may be stuck — inspect the last turn, then give it direction with a message and /ralph start, or start a fresh session.'
						: 'Ralph auto loop stopped: the iteration ended without doing any work (no tool calls, no task completed, no new tasks added). The model may be stuck — inspect the last turn, then re-arm the loop by adding or completing a todo with ralph_todo, or start a fresh session.'
					);
					return;
				}
				queueCycle(ctx, 'iteration-ended');
				return;
			}

			// Goal mode: a turn that made no progress — the goal is still open, no
			// task is open, nothing was completed, and the plan did not grow — and
			// did not cycle (under budget) is a stall. Stop with a clear notice
			// instead of looping on an empty plan.
			if (
				state.mode === 'goal' &&
				goalStatus(current) === 'open' &&
				isBacklogFinished(current, state.category) &&
				!planGrew(state.baseline, current, state.category)
			) {
				stopLoop(
					ctx,
					'Ralph goal loop stopped: the goal is still open but this iteration made no progress (no task completed and no new tasks added). Add tasks to the plan or complete the goal to continue.'
				);
				return;
			}
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			ctx.ui.notify(`Ralph loop could not read ${state.todoPath}: ${message}`, 'error');
			return;
		}
	});

	const requestPause = (ctx: ExtensionCommandContext) => {
		if (!state?.enabled) {
			ctx.ui.notify('No active Ralph loop to pause.', 'info');
		} else if (state.blocked) {
			ctx.ui.notify('Ralph is already waiting for you. See /ralph review.', 'info');
		} else if (state.paused || state.stopRequested) {
			ctx.ui.notify(state.paused ? 'Ralph is already paused.' : 'Ralph is already stopping.', 'info');
		} else {
			pauseLoop(ctx, ctx.isIdle()
				? 'Ralph paused. Use /ralph resume to continue.'
				: 'Ralph will pause after the current turn. Use /ralph resume to continue.');
		}
	};

	const requestResume = (ctx: ExtensionCommandContext, note?: string) => {
		if (state?.enabled && state.blocked) {
			ctx.ui.notify('Ralph is waiting for your input. See /ralph review; resume does not clear it.', 'info');
		} else if (!state?.enabled || !state.paused) {
			ctx.ui.notify('No paused Ralph loop to resume.', 'info');
		} else if (!ctx.isIdle()) {
			ctx.ui.notify('Wait for the current turn to finish, then use /ralph resume.', 'info');
		} else {
			const prompt = resumePausedLoop(ctx, note);
			if (prompt !== undefined) pi.sendUserMessage(prompt);
		}
	};

	const dashboard = (ctx: ExtensionCommandContext): RalphDashboard => {
		const active = state?.enabled ? state : undefined;
		const auto = autoModeEnabled();
		const usage = contextUsageFraction(ctx);
		const word = loopStatusWord();
		const title = word === 'on' ? 'Running' : word[0]!.toUpperCase() + word.slice(1);
		const status = active
			? (word.includes('goal') ? title : `${title} · ${active.mode}`)
			: auto ? (goalDraft ? 'Idle · auto paused for draft' : 'Idle · auto armed') : 'Idle · auto off';
		return {
			status,
			iteration: active ? `${active.iteration}/${active.maxIterations}` : undefined,
			stalls: active?.maxStalledIterations ? `${active.progress?.streak ?? 0}/${active.maxStalledIterations}` : undefined,
			context: formatContextUsage(usage, active?.contextThreshold ?? contextThresholdFor(config, ctx)),
			usage,
			cycle: active?.cycleOn ?? (auto ? config.cycleOn.auto : config.cycleOn.tasks),
			dnd: active?.dndMode ?? effectiveDndMode(),
			rollover: config.rollover.enabled,
			action: !active || active.blocked || active.stopRequested ? undefined
				: !active.paused ? 'pause' : ctx.isIdle() ? 'resume' : undefined
		};
	};

	const applyScopedConfig = (ctx: ExtensionContext) => {
		const before = config;
		const profiles = profileStack(ctx);
		config = resolvedLoop(profiles);
		const nextWorkers = resolvedWorkers(profiles);
		if ((workers.enabled && !nextWorkers.enabled) || (workers.directEdits && !nextWorkers.directEdits) ||
			JSON.stringify(workers.tools) !== JSON.stringify(nextWorkers.tools)) workerTool.cancel();
		workers = nextWorkers;
		syncToolActivation();
		if (state?.enabled) {
			const next = {
				...state,
				cycleOn: before.cycleOn[state.mode] === config.cycleOn[state.mode] ? state.cycleOn : config.cycleOn[state.mode],
				...(before.commitPolicy !== config.commitPolicy ? { commitPolicy: config.commitPolicy, configuredCommitPolicy: undefined } : {}),
				dndMode: effectiveDndMode(),
				maxIterations: config.maxIterations,
				maxStalledIterations: config.maxStalledIterations,
				checkpointCapChars: config.checkpointCapChars,
				contextThreshold: contextThresholdFor(config, ctx)
			};
			if (next.cycleOn !== state.cycleOn || next.commitPolicy !== state.commitPolicy || next.dndMode !== state.dndMode ||
				next.maxIterations !== state.maxIterations || next.maxStalledIterations !== state.maxStalledIterations ||
				next.checkpointCapChars !== state.checkpointCapChars || next.contextThreshold !== state.contextThreshold) persistState(next);
		}
		updateStatus(ctx);
	};
	const refreshConfigBranch = (ctx: ExtensionContext) => {
		const branch = gitBranch(ctx.cwd);
		if (branch !== configBranch) {
			configBranch = branch;
			applyScopedConfig(ctx);
		}
		return branch;
	};
	const prepareConfig = async (ctx: ExtensionCommandContext) => {
		const branch = refreshConfigBranch(ctx);
		let scope: ConfigScope = 'directory';
		const keyFor = (id: string) => id === 'contextThreshold' ? thresholdPrefix + DEFAULT_MODEL_CONFIG_KEY : id;
		const editProfiles = () => {
			const profiles = profileStack(ctx);
			if (scope !== 'session') profiles.session = {};
			if (scope === 'global') profiles.directory = {};
			return profiles;
		};
		const modelRows = () => workerItems(ctx, resolvedWorkers(editProfiles()), numericSettingSubmenu, pi.events, pi);
		let effectiveProfiles = profileStack(ctx);
		const detail = (id: string) => {
			const profiles = effectiveProfiles;
			const key = keyFor(id);
			const effective = resolvedValue(profiles, key);
			const saved = overrideValue(profiles[scope], key);
			const display = (value: string) => {
				if (key.endsWith('.tools') && validValue(key, value)) return JSON.parse(value).join(', ') || 'none';
				return key === 'worker.maxDelegationsPerTask' && value === '0' ? 'Unlimited' : value;
			};
			return {
				saved: display(saved ?? 'Unset'),
				inUse: effective ? `${display(effective.value)} (${scopeNames[effective.scope]})` : 'None'
			};
		};
		const items: SettingItem[] = [
			{
				id: 'scope',
				label: 'Save to',
				description: 'Rows show what is saved in this scope. In use shows the value Ralph is using now. Session overrides Directory, then Global.',
				currentValue: 'directory',
				values: [...configScopes]
			},
			{
				id: 'contextThreshold',
				label: 'Default threshold',
				description: 'Enter edits the default for models without an override. To change the current override, open Model overrides.',
				currentValue: contextThresholdLabel(contextThresholdFor(config, ctx)),
				submenu: (currentValue, done) =>
					numericSettingSubmenu(
						'Context percentage (10–100)',
						currentValue.replace(/%$/, ''),
						(value) => {
							const percentage = Number(value.trim().replace(/%$/, ''));
							if (!Number.isFinite(percentage) || percentage < 10 || percentage > 100) {
								ctx.ui.notify('Context percentage must be a number from 10 to 100.', 'error');
								return undefined;
							}
							return contextThresholdLabel(percentage / 100);
						},
						done
					)
			},
			{
				id: 'maxIterations',
				label: 'Maximum iterations',
				description: 'Absolute context limit, including planning and review. Use 30 for a longer run.',
				currentValue: String(config.maxIterations),
				submenu: (currentValue, done) =>
					numericSettingSubmenu(
						'Maximum iterations (positive whole number)',
						currentValue,
						(value) => {
							const iterations = Number(value.trim());
							if (!isMaxIterations(iterations)) {
								ctx.ui.notify('Maximum iterations must be a positive whole number.', 'error');
								return undefined;
							}
							return String(iterations);
						},
						done
					)
			},
		{
			id: 'checkpointCapChars',
			label: 'Checkpoint note guideline',
			description:
				'Cap the checkpoint preview carried into the next iteration. The full note is kept; 0 disables the cap.',
			currentValue: String(config.checkpointCapChars),
			submenu: (currentValue, done) =>
				numericSettingSubmenu(
					'Checkpoint note guideline in characters (0 disables)',
					currentValue,
					(value) => {
						const cap = Number(value.trim());
						if (!isCheckpointCapChars(cap)) {
							ctx.ui.notify('Checkpoint note guideline must be a whole number of 0 or more.', 'error');
							return undefined;
						}
						return String(cap);
					},
					done
				)
		},
		{
			id: 'compactionMode',
				label: 'Compaction mode',
				description:
					'Replace finished iterations with a summary in the TUI. This does not need a model call.',
				currentValue: config.compactionMode ? 'enabled' : 'disabled',
				values: ['enabled', 'disabled']
			},
			{
				id: 'finishUpWorkToolLimit',
				label: 'Finish-up: work call limit',
				description:
					'Work calls allowed during handoff before a reminder, excluding backlog tools. 0 reminds on the first work call.',
				currentValue: String(config.finishUpWorkToolLimit),
				submenu: (currentValue, done) =>
					numericSettingSubmenu(
						'Finish-up work call limit (whole number of 0 or more)',
						currentValue,
						(value) => {
							const limit = Number(value.trim());
							if (!isFinishUpWorkToolLimit(limit)) {
								ctx.ui.notify('The finish-up work call limit must be a whole number of 0 or more.', 'error');
								return undefined;
							}
							return String(limit);
						},
						done
					)
			},
			{
				id: 'dndMode',
				label: 'Do Not Disturb',
				description: 'Make work decisions independently and keep working on the current task. New decision requests are rejected without pausing. Goal approval is unchanged.',
				currentValue: config.dndMode ? 'enabled' : 'disabled',
				values: ['enabled', 'disabled']
			},
			{
				id: 'autoMode',
				label: 'Auto mode',
				description:
					'Auto arms Ralph at the context budget or on a backlog add/complete. It also makes /ralph start use the auto loop.',
				currentValue: config.autoMode,
				values: ['off', 'on']
			},
			{
				id: 'cycleOnTasks',
				label: 'Cycle: task loop',
				description:
					'Start fresh after each completed task (task), or when context runs low (budget).',
				currentValue: config.cycleOn.tasks,
				values: ['task', 'budget']
			},
			{
				id: 'cycleOnGoal',
				label: 'Cycle: goal loop',
				description:
					'Choose when goal work cycles: on task boundaries or at the context budget. Goal review still starts fresh.',
				currentValue: config.cycleOn.goal,
				values: ['task', 'budget']
			},
			{
				id: 'cycleOnAuto',
				label: 'Cycle: auto loop',
				description:
					'Start fresh after each completed auto task (task), or when context runs low (budget).',
				currentValue: config.cycleOn.auto,
				values: ['task', 'budget']
			},
			{
				id: 'rolloverEnabled',
				label: 'Auto session rollover',
				description:
					'At a cycle boundary, move an oversized session to a fresh Pi session. Manual rollover is always available.',
				currentValue: config.rollover.enabled ? 'enabled' : 'disabled',
				values: ['enabled', 'disabled']
			},
			{
				id: 'rolloverMaxMB',
				label: 'Session file limit (MB)',
				description:
					'Roll over when the session file (the transcript, which only ever grows) reaches this size. Requires auto session rollover enabled.',
				currentValue: String(config.rollover.maxMB),
				submenu: (currentValue, done) =>
					numericSettingSubmenu(
						'Rollover session file limit (positive whole number, MB)',
						currentValue,
						(value) => {
							const limit = Number(value.trim());
							if (!Number.isFinite(limit) || limit < 1) {
								ctx.ui.notify('The file limit must be a positive whole number of megabytes.', 'error');
								return undefined;
							}
							return String(Math.round(limit));
						},
						done
					)
			},
			{
				id: 'rolloverMaxMessages',
				label: 'Message limit',
				description:
					'Roll over when the session transcript reaches this many messages. Requires auto session rollover enabled.',
				currentValue: String(config.rollover.maxMessages),
				submenu: (currentValue, done) =>
					numericSettingSubmenu(
						'Rollover message limit (whole number of at least 10)',
						currentValue,
						(value) => {
							const limit = Number(value.trim());
							if (!Number.isInteger(limit) || limit < 10) {
								ctx.ui.notify('The message limit must be a whole number of at least 10.', 'error');
								return undefined;
							}
							return String(limit);
						},
						done
					)
			},
			{
				id: 'commitPolicy',
				label: 'Commit policy',
				description: 'milestone — group related verified tasks; commit before handoff or stopping. task — one local commit per verified task. manual — leave commits to you. Never push.',
				currentValue: config.commitPolicy,
				values: [...COMMIT_POLICIES]
			},
			{
				id: 'maxStalledIterations',
				label: 'Stalled iteration limit',
				description: 'Pause after consecutive handoffs with no new evidence; 0 disables the guard.',
				currentValue: String(config.maxStalledIterations),
				submenu: (current, done) => numericSettingSubmenu('Stalled iterations (0 disables)', current, value => {
					if (value.trim() && isCheckpointCapChars(Number(value))) return String(Number(value));
					ctx.ui.notify('Enter a nonnegative whole number.', 'error');
					return undefined;
				}, done)
			},
			{
				id: 'contextModels', label: 'Model overrides', currentValue: '',
				description: 'The current model override is bold. Clear a percentage to remove it in this scope, or choose Add to search.'
			},
			...modelRows()
		];
		const thresholdEditor = items.find(i => i.id === 'contextThreshold')!.submenu!;
		const safeModel = (key: string) => key.includes('/') && !/[\p{Cc}\p{Cf}]/u.test(key);
		const activeThreshold = () => {
			const model = modelConfigKey(ctx);
			const found = resolvedValue(effectiveProfiles, thresholdPrefix + model);
			const value = contextThresholdLabel(state?.enabled ? state.contextThreshold : contextThresholdFor(config, ctx));
			// A restored loop can still be using its saved threshold rather than today's settings.
			const matches = found && contextThresholdLabel(Number(found.value.slice(0, -1)) / 100) === value;
			const override = !!matches && found.key !== keyFor('contextThreshold');
			const source = matches ? `${scopeNames[found.scope]} ${override ? 'model override' : 'fallback'}` : 'Active loop';
			return { value, source, override, model: safeModel(model) ? model : '' };
		};
		const configured = () => [...new Set(Object.values(effectiveProfiles).flatMap(p => Object.keys(p)
			.filter(k => k.startsWith(thresholdPrefix) && overrideValue(p, k) !== undefined)
			.map(k => k.slice(thresholdPrefix.length)).filter(safeModel)))].sort();
		const choices = new Map(items.map(item => [item.id, item.values]));
		const refreshRows = () => {
			effectiveProfiles = profileStack(ctx);
			const profiles = editProfiles();
			const workerRows = modelRows();
			for (const item of items) {
				if (item.id === 'scope') continue;
				const key = keyFor(item.id);
				if (item.id === 'contextModels') { item.currentValue = `${configured().length} configured`; continue; }
				const workerRow = workerRows.find(row => row.id === item.id);
				const values = workerRow ? workerRow.values : choices.get(item.id);
				const saved = overrideValue(profiles[scope], key);
				item.values = values && saved !== undefined ? [...values, UNSET] : values;
				item.currentValue = resolvedValue(profiles, key)?.value ?? '';
			}
		};
		for (const item of items) {
			if (item.id === 'scope' || item.id === 'contextModels') continue;
			const description = Object.getOwnPropertyDescriptor(item, 'description');
			Object.defineProperty(item, 'description', {
				get: () => `${effectiveLabel(item.id, detail(item.id).inUse)}. ${description?.get?.call(item) ?? description?.value ?? ''}`,
				configurable: true
			});
		}
		refreshRows();
		const change = (id: string, value: string) => {
				try {
					if (id === 'scope') {
						scope = value as ConfigScope;
						return;
					}
					if (scope === 'directory' && gitBranch(ctx.cwd) !== branch) throw Error('Git branch changed; reopen /ralph config');
					const key = keyFor(id);
					const changes: Record<string, string | undefined> = { [key]: value === UNSET ? undefined : value };
					if (value !== UNSET && !validValue(key, value)) throw Error('Invalid setting value');
					if (value !== UNSET && isWorkerModelSetting(id)) {
						const before = resolvedWorkers(editProfiles());
						const next = changeWorkerSetting(ctx, before, items, id, value, pi.events);
						if (id.endsWith('.model')) {
							const thinking = id.replace(/\.model$/, '.thinking');
							const oldValue = workerValues(before)[thinking];
							const newValue = workerValues(next)[thinking];
							if (oldValue !== newValue) changes[thinking] = newValue;
						}
					}
					if (scope === 'session' && value === UNSET) {
						if (id === 'dndMode') { dndOverride = undefined; pi.appendEntry(DND_OVERRIDE_TYPE, null); }
						if (id === 'autoMode') { autoOverride = undefined; pi.appendEntry(AUTO_OVERRIDE_TYPE, null); }
					}
					saveOverrides(ctx, branch, scope, changes, `Ralph ${scopeNames[scope]} setting ${value === UNSET ? 'unset' : 'saved'}.`);
					if (!isWorkerSetting(id)) pi.appendEntry(CONFIG_TYPE, { usesScopedSettings: true });
					applyScopedConfig(ctx);
				} catch (error) {
					ctx.ui.notify(`Could not change Ralph setting: ${error}`, 'error');
				} finally {
					refreshRows();
				}
		};
		return (theme: RalphViewTheme, onClose: () => void, requestRender: () => void, height: () => number) =>
			createRalphSettings(items, theme, change, onClose, requestRender, height, detail, {
				activeThreshold,
				openModels: (close, rows) => contextModels(
					ctx.modelRegistry.getAvailable().map(m => `${m.provider}/${m.id}`).filter(safeModel).sort(), configured(),
					model => detail(thresholdPrefix + model), thresholdEditor,
					(model, value) => change(thresholdPrefix + model, value), close,
					{ current: modelConfigKey(ctx), bold: row => theme.bold(row), height: rows })
			});
	};

	const openConfig = async (ctx: ExtensionCommandContext) => {
		if (ctx.mode !== 'tui') {
			ctx.ui.notify('/ralph config requires TUI mode', 'error');
			return;
		}
		const build = await prepareConfig(ctx);
		await ctx.ui.custom((tui, theme, _kb, done) =>
			build(theme, () => done(undefined), () => tui.requestRender(), () => tui.terminal?.rows ?? 40),
			{ overlay: true, overlayOptions: { anchor: 'center', width: CONFIG_PANEL_WIDTH, maxHeight: CONFIG_PANEL_HEIGHT } }
		);
		await configWrite;
	};

	/**
	 * Open the Ralph home view (bare /ralph or /ralph <file>): a pinned goal
	 * row above the list rows; enter on a list opens the task view for it.
	 * Source: an explicit file, else the active loop's backlog, else the
	 * session's ralph file.
	 */
	const openHome = async (ctx: ExtensionCommandContext, fileArg?: string): Promise<void> => {
		const candidates = fileArg
			? [resolveProjectFile(ctx.cwd, fileArg)].filter((p): p is string => p !== undefined)
			: state?.enabled
				? [state.todoPath]
				: [autoTodoPath(ctx)];
		let todoPath: string | undefined;
		for (const candidate of candidates) {
			if (!candidate) continue;
			// The path may predate the SQLite migration: when the recorded name
			// no longer exists, follow the format sibling (.ralph ↔ .db).
			if (await pathExists(candidate)) {
				todoPath = candidate;
			} else {
				const sibling = Backlog.formatSibling(candidate);
				if (sibling === candidate || !(await pathExists(sibling))) continue;
				todoPath = sibling;
			}
			break;
		}
		if (!todoPath) {
			if (fileArg) {
				ctx.ui.notify(`Could not read ${fileArg}`, 'error');
				return;
			}
			// No backlog yet: create an empty one at the session ralph file so
			// the home view can be used (add a goal, add tasks, start a loop).
			const createPath = state?.enabled ? state.todoPath : autoTodoPath(ctx);
			try {
				Backlog.empty().save(createPath);
				workerTool.revalidatePaused();
			} catch (error) {
				ctx.ui.notify(
					`Could not create a new backlog at ${createPath}: ${error instanceof Error ? error.message : String(error)}`,
					'error'
				);
				return;
			}
			todoPath = createPath;
		}
		const rel = relative(ctx.cwd, todoPath);
		const title = rel && !rel.startsWith('..') ? rel : basename(todoPath);
		const loadBacklog = (): Backlog | undefined => {
			try {
				// The view only renders ralph backlogs; Markdown backlogs must be
				// imported first (see below).
				return Backlog.open(todoPath!);
			} catch {
				return undefined;
			}
		};
		let initial: Backlog | undefined;
		try {
			initial = Backlog.open(todoPath);
		} catch (error) {
			if (error instanceof NotRalphBacklogError) {
				ctx.ui.notify('Todo entries empty. Import data with /ralph import', 'info');
				return;
			}
			initial = undefined;
		}
		if (!initial) {
			ctx.ui.notify(`Could not parse ${todoPath} as a Ralph backlog`, 'error');
			return;
		}
		// Persist a backlog mutation: run fn on the given backlog instance and
		// write the result to disk. Return false when the change was not saved
		// (the view keeps showing the previous data).
		const persist = async (backlog: Backlog, fn: (b: Backlog) => void): Promise<boolean> => {
			try {
				fn(backlog);
			} catch (error) {
				ctx.ui.notify(`Could not update ${title}: ${error instanceof Error ? error.message : String(error)}`, 'error');
				return false;
			}
			try {
				// Keep the status bar's cached task count in sync with GUI
				// mutations, like the ralph tool paths do.
				await commitBacklog(todoPath, backlog, ctx, countCategory(state));
				return true;
			} catch (error) {
				ctx.ui.notify(`Could not save ${title}: ${error instanceof Error ? error.message : String(error)}`, 'error');
				return false;
			}
		};
		// The views render as overlays on top of the chat, so the chat layout
		// and its scroll position are untouched while they are open (closing a
		// view no longer disturbs where the chat was scrolled). One overlay
		// hosts both stages (home view, task view) and swaps between them
		// without closing: closing between stages would let the chat behind
		// flash for a frame. Both stages use the todos view's layout: the
		// list is pinned to the top, the key hints sit on the bottom line,
		// and the lines in between are blank so the chat behind is blacked
		// out; both size to 90% of terminal height so the status footer
		// stays visible.
		const OVERLAY_MAX_HEIGHT = '90%';
		const viewHeight = () => Math.max(10, Math.floor((process.stdout.rows ?? 40) * 0.9));
		// The backlog instance the view currently renders; refreshed from
		// disk on every home round (a task-view round may have renamed or
		// added lists).
		let source: Backlog = initial;
		await ctx.ui.custom((tui, theme, keybindings, done) => {
			// The stage currently rendered. Swapping stages does not close
			// the overlay, so the chat behind never flashes through.
			let settings: ReturnType<typeof createRalphSettings> | undefined;
			let loadingSettings = false;
			const showSettings = async () => {
				loadingSettings = true;
				try {
					const build = await prepareConfig(ctx);
					if (loadingSettings) settings = build(theme, () => { settings = undefined; }, () => tui.requestRender(), viewHeight);
				} catch (error) {
					ctx.ui.notify(`Could not open Ralph settings: ${error}`, 'error');
				} finally {
					loadingSettings = false;
					tui.requestRender();
				}
			};
			let stage: RalphHome | TodosView | undefined;
			const showStage = (next: RalphHome | TodosView) => {
				stage?.dispose();
				stage = next;
				tui.requestRender();
			};
			const showView = (category?: string) => {
				showStage(
					createTodosView({
						backlog: source,
						keybindings,
						tui,
						title,
						category,
						theme,
						height: viewHeight,
						requestRender: () => tui.requestRender(),
						onClose: () => done('quit'),
						onBack: () => showHome(),
						reload: loadBacklog,
						mutate: persist,
						onStartLoop: (loopCategory) => {
							void startLoop(ctx, { category: loopCategory, goal: false });
						}
					})
				);
			};
			const showHome = () => {
				const fresh = loadBacklog();
				if (fresh) source = fresh;
				showStage(
					createRalphHome({
						backlog: source,
						keybindings,
						tui,
						title,
						theme,
						height: viewHeight,
						requestRender: () => tui.requestRender(),
						onClose: () => done(undefined),
						reload: loadBacklog,
						mutate: persist,
						dashboard: fileArg ? undefined : () => dashboard(ctx),
						onConfig: () => void showSettings(),
						onLoopAction: action => {
							if (action === 'pause') {
								requestPause(ctx);
								tui.requestRender();
							} else {
								done(undefined);
								requestResume(ctx);
							}
						},
						onOpenList: (category) => showView(category),
						onStartGoalLoop: () => {
							void startLoop(ctx, { goal: true });
						}
					})
				);
			};
			showHome();
			return {
				render: (width: number) => {
					if (!settings) return stage?.render(width) ?? [];
					const lines = settings.render(width).slice(0, viewHeight());
					while (lines.length < viewHeight()) lines.push('');
					return lines;
				},
				handleInput: (data: string) => {
					if (!loadingSettings) (settings ?? stage)?.handleInput(data);
				},
				invalidate: () => {
					settings?.invalidate();
					stage?.invalidate();
				},
				dispose: () => {
					loadingSettings = false;
					stage?.dispose();
				}
			};
		}, { overlay: true, overlayOptions: { width: '100%', maxHeight: OVERLAY_MAX_HEIGHT } });
	};

	pi.registerFlag('ralph-goal', {
		description:
			'Start the Ralph goal loop at session start: inline goal text, or a path to a goal file inside the project (a leading H1 heading marker is stripped)',
		type: 'string'
	});
	pi.registerFlag('ralph-max-context', {
		description: 'Context percentage (0-100) at which Ralph starts a fresh iteration — overrides the session setting for this process',
		type: 'string'
	});
	pi.registerFlag('ralph-cycle', {
		description: 'Cycle mode for every loop in this session — task (a fresh iteration after every completed task) or budget (only at the context budget)',
		type: 'string'
	});

	const showWorkers = async (ctx: ExtensionContext, quick = false) => {
		const monitor = workerTool.monitor;
		monitor.loadRecent();
		const rows = monitor.rows();
		const openId = quick ? (rows.find(row => row.status === 'running') ?? rows[0])?.id : undefined;
		await ctx.ui.custom<void>((tui, theme, _kb, done) => workerView(monitor, tui, () => workers,
			theme, () => tui.terminal?.rows ?? 40, () => tui.requestRender(), done, openId,
			(id, question) => workerTool.followUp(ctx, id, question)),
			{ overlay: true, overlayOptions: { width: '100%', maxHeight: '100%' } });
	};
	pi.registerShortcut('alt+w', {
		description: 'Open the active Ralph worker session',
		handler: ctx => showWorkers(ctx, true)
	});

	pi.registerCommand('ralph', {
		description: `Ralph home and loop control: ${RALPH_COMMAND_SUMMARY}. Bare /ralph opens Ralph Home.`,
		getArgumentCompletions: (prefix): AutocompleteItem[] | null => {
			const matches = RALPH_COMMANDS
				.filter(({ value }) => value.startsWith(prefix.toLowerCase()))
				.map(({ value, usage, description }) => ({ value, label: value, description: `${usage} — ${description}` }));
			return matches.length > 0 ? matches : null;
		},
		handler: async (args, ctx) => {
			// Notes and reasons are free text, not shell-like arguments. Preserve
			// quotes and line breaks when forwarding the human's direction.
			const freeText = /^(resume|reject)(?:\s+([\s\S]*))?$/i.exec(args.trim());
			const commandArgs = freeText ? [freeText[1]!, freeText[2]?.trim() ?? ''] : parseCommandArguments(args.trim());
			if (!commandArgs) {
				ctx.ui.notify(`Usage: ${RALPH_COMMAND_SUMMARY} (quote paths containing spaces)`, 'warning');
				return;
			}
			const command = commandArgs[0]?.toLowerCase() ?? '';
			if (command === 'workers') {
				if (ctx.mode !== 'tui') ctx.ui.notify('/ralph workers requires TUI mode', 'error');
				else if (commandArgs.length === 2 && commandArgs[1] === 'zellij') {
					try { await workerPane.open(workerTool.monitor, () => workers); }
					catch (error) { ctx.ui.notify(`Cannot open worker pane: ${error}`, 'warning'); }
				} else if (commandArgs[1] === 'zellij' && commandArgs[2] === 'sessions' && commandArgs.length === 3) {
					try {
						transcriptPanes.enable(message => ctx.ui.notify(message, 'warning'));
						workerTool.monitor.attachTranscripts();
						ctx.ui.notify('Active and new workers open transcript panes, including tool inputs and file contents.', 'info');
					} catch (error) { ctx.ui.notify(`Cannot enable worker transcripts: ${error}`, 'warning'); }
				} else if (commandArgs[1] === 'zellij' && commandArgs[2] === 'sessions' && commandArgs[3] === 'off' && commandArgs.length === 4) {
					workerTool.monitor.detachTranscripts();
					transcriptPanes.close();
					ctx.ui.notify('Worker transcript panes disabled.', 'info');
				} else if (commandArgs.length !== 1) ctx.ui.notify('Usage: /ralph workers [zellij [sessions [off]]]', 'warning');
				else await showWorkers(ctx);
				return;
			}
			if (command === 'draft') {
				if (commandArgs.length > 2 || (commandArgs.length === 2 && commandArgs[1] !== 'discard')) {
					ctx.ui.notify('Usage: /ralph draft [discard]', 'warning');
					return;
				}
				const body = goalDraft?.body ?? legacyDraft(ctx);
				if (!body) {
					ctx.ui.notify('No goal draft. Ask the assistant to draft a goal with you.', 'info');
				} else if (!ctx.isIdle() || confirmedGoal) {
					ctx.ui.notify('Wait for the current turn to finish before changing the draft.', 'warning');
				} else if (commandArgs[1] === 'discard') {
					setGoalDraft(ctx);
					updateStatus(ctx);
					ctx.ui.notify('Goal draft discarded.', 'info');
				} else {
					try {
						const proposal = await reviewGoal(ctx, body, 'review-draft');
						if (proposal) await withBacklogLock(proposal.todoPath, () => startLoop(ctx, { goal: true }, proposal));
					} catch (error) {
						ctx.ui.notify(error instanceof Error ? error.message : String(error), 'warning');
					}
				}
				return;
			}
			if (command === 'dnd') {
				const value = commandArgs[1]?.toLowerCase();
				if (commandArgs.length > 2 || (value !== undefined && value !== 'on' && value !== 'off')) {
					ctx.ui.notify('Usage: /ralph dnd [on | off]', 'warning');
					return;
				}
				dndOverride = value === undefined ? !effectiveDndMode() : value === 'on';
				delete sessionConfig.dndMode;
				pi.appendEntry(DND_OVERRIDE_TYPE, dndOverride);
				if (state?.enabled) persistState({ ...state, dndMode: dndOverride });
				updateStatus(ctx);
				ctx.ui.notify(`Do Not Disturb ${dndOverride ? 'on' : 'off'} for this session.`, 'info');
				return;
			}
			if (command === 'auto') {
				const value = commandArgs[1]?.toLowerCase();
				if (commandArgs.length > 2 || (value !== undefined && !isAutoMode(value))) {
					ctx.ui.notify('Usage: /ralph auto [on | off]', 'warning');
					return;
				}
				const mode = value ?? (autoModeEnabled() ? 'off' : 'on');
				persistAutoOverride(mode);
				if (mode === 'on') {
					autoInterceptSuspended = false;
					syncToolActivation();
				}
				updateStatus(ctx);
				ctx.ui.notify(`Ralph auto mode ${mode} for this session.`, 'info');
				return;
			}
			if (command === 'pause') {
				if (commandArgs.length !== 1) ctx.ui.notify('Usage: /ralph pause', 'warning');
				else requestPause(ctx);
				return;
			}
			if (command === 'resume') {
				requestResume(ctx, commandArgs[1] || undefined);
				return;
			}
			if (command === 'review' || command === 'next') {
				if (commandArgs.length !== 1) {
					ctx.ui.notify(`Usage: /ralph ${command}`, 'warning');
					return;
				}
				if (command === 'review' && state?.enabled && state.blocked && (state.mode !== 'goal' || goalState !== 'claimed')) {
					ctx.ui.notify(`Ralph is waiting for your decision:\n\n${state.blockedItem ?? 'No question was recorded.'}`, 'info');
					return;
				}
				const sessionPath = autoTodoPath(ctx);
				const active = state?.enabled ? state : undefined;
				const todoPath = active?.todoPath ?? sessionPath;
				try {
					const backlog = Backlog.open(todoPath, { readOnly: true });
					const goal = backlog.goal();
					const issues = command === 'review' && goal?.receipt
						? await reviewIssues(ctx.cwd, getAgentDir(), goal.body, goal.receipt) : undefined;
					const warnings = issues ? [...issues.errors, ...issues.warnings].map(s => 'Warning: ' + s) : [];
					const selected = active && activeTask(active, backlog);
					const result = command === 'next'
						? selected ? formatNextTask(backlog, selected, countCategory(active)) : nextTaskPreview(backlog, todoPath === sessionPath, countCategory(active))
						: goal?.status === 'claimed'
							? [...warnings, reviewSummary(goal.receipt), formatGoal(goal), 'Use /ralph approve or /ralph reject <reason>.'].join('\n\n')
							: 'Nothing is waiting for your review.';
					ctx.ui.notify(result, 'info');
				} catch (error) {
					if (isMissingFileError(error)) {
						ctx.ui.notify(command === 'next' ? 'No Ralph backlog yet.' : 'Nothing is waiting for your review.', 'info');
					} else {
						ctx.ui.notify(`Could not read the Ralph backlog: ${error instanceof Error ? error.message : String(error)}`, 'warning');
					}
				}
				return;
			}
			if (command === 'reject') {
				const reason = commandArgs[1];
				if (!reason || !ctx.isIdle()) {
					ctx.ui.notify('Use /ralph reject <reason> after the current turn has finished.', 'warning');
					return;
				}
				if (state?.enabled && state.mode !== 'goal') {
					ctx.ui.notify('Stop the current Ralph loop before rejecting a goal.', 'warning');
					return;
				}
				const active = state?.enabled ? state : undefined;
				const todoPath = active?.todoPath ?? autoTodoPath(ctx);
				try {
					await withBacklogLock(todoPath, async () => {
						const backlog = await loadTargetBacklog(todoPath, '/ralph reject');
						if (backlog.goal()?.status !== 'claimed') throw new Error('there is no claimed goal to reject');
						backlog.withdrawGoal(reason);
						backlog.save(todoPath);
						if (state?.enabled && state.mode === 'goal' && state.todoPath === todoPath) {
							refreshCounts(backlog, countCategory(state));
							persistState({ ...state, blocked: false, blockedItem: undefined, paused: false });
							updateStatus(ctx);
							pi.sendUserMessage(`${automatedPrefix()}The user rejected the goal claim. Continue working on what is missing:\n\n${reason}`);
						}
					});
					if (!active) await startLoop(ctx, { goal: true, category: state?.mode === 'goal' ? state.category : undefined });
				} catch (error) {
					ctx.ui.notify(`Could not reject the Ralph goal: ${error instanceof Error ? error.message : String(error)}`, 'warning');
				}
				return;
			}
			if (command === 'approve') {
				if (commandArgs.length !== 1 || !ctx.isIdle()) {
					ctx.ui.notify('Use /ralph approve with no arguments after the current turn has finished.', 'warning');
					return;
				}
				const todoPath = state?.enabled && state.mode === 'goal' ? state.todoPath : autoTodoPath(ctx);
				try {
					await withBacklogLock(todoPath, async () => {
						let backlog = await loadTargetBacklog(todoPath, '/ralph approve');
						const goal = backlog.goal();
						if (goal?.status !== 'claimed') throw new Error('there is no claimed goal to approve');
						if (goal.receipt) {
							const { errors, warnings } = await reviewIssues(ctx.cwd, getAgentDir(), goal.body, goal.receipt);
							if (errors.length) throw new Error(errors.join('; ') + '. Use /ralph reject <reason> and reverify.');
							if (warnings.length) ctx.ui.notify(warnings.join('; '), 'warning');
							backlog = Backlog.open(todoPath);
							if (JSON.stringify(backlog.goal()) !== JSON.stringify(goal)) throw new Error('Claim changed; review again.');
						}
						if (backlog.counts().open) throw new Error('There are open tasks. Reject the claim and finish them.');
						backlog.confirmGoal();
						backlog.save(todoPath);
						if (state?.enabled && state.todoPath === todoPath && state.mode === 'goal') {
							stopLoop(ctx, 'Ralph goal loop stopped because the goal is complete (approved by you)');
						} else {
							ctx.ui.notify('Ralph goal is complete (approved by you)', 'info');
						}
					});
				} catch (error) {
					ctx.ui.notify(`Could not approve the Ralph goal: ${error instanceof Error ? error.message : String(error)}`, 'warning');
				}
				return;
			}
			if (command === 'stop') {
				if (!state?.enabled) {
					workerTool.cancel();
					ctx.ui.notify('Ralph loop is already stopped', 'info');
					return;
				}
				const stopArgs = commandArgs.slice(1);
				if (stopArgs.length > 1 || (stopArgs[0] !== undefined && stopArgs[0] !== '--force')) {
					ctx.ui.notify('Usage: /ralph stop [--force]', 'warning');
					return;
				}
				if (stopArgs[0] === '--force') {
					// Force stop: end the loop immediately instead of waiting for the
					// iteration/cycle boundary — abort the in-flight run (iteration,
					// recording turn, or compaction) and drop the pending cycle.
					// Progress since the last recording turn is not recorded; the
					// durable state is the backlog and the repository.
					if (!ctx.isIdle()) ctx.abort();
					// Force stop disables auto mode at its current scope. A graceful
					// stop only suspends the intercept and keeps the setting.
					const autoModeOff = state.mode === 'auto' && autoModeEnabled();
					if (autoModeOff) {
						if (autoOverride !== undefined) persistAutoOverride('off');
						else {
							const branch = refreshConfigBranch(ctx);
							saveOverrides(ctx, branch, overrideValue(sessionConfig, 'autoMode') !== undefined ? 'session' : 'directory', { autoMode: 'off' });
							pi.appendEntry(CONFIG_TYPE, { usesScopedSettings: true });
							applyScopedConfig(ctx);
							await configWrite;
						}
					}
					stopLoop(ctx, autoModeOff ? 'Ralph loop stopped (forced); auto mode is now off' : 'Ralph loop stopped (forced)');
					return;
				}

				// A checkpoint/fresh-context cycle can be queued after the prior agent
				// turn settles, so Pi can report idle despite Ralph having a continuation
				// pending. Treat that queued cycle as part of the current iteration and
				// stop at the next agent_settled event.
				if (ctx.isIdle() && (!state.cycleQueued || state.paused || state.blocked)) {
					stopLoop(ctx, 'Ralph loop stopped');
				} else {
					persistState({ ...state, stopRequested: true });
					updateStatus(ctx);
					ctx.ui.notify('Ralph will stop after the current iteration', 'info');
				}
				return;
			}
			if (command === 'config') {
				if (commandArgs[1] === 'long-run') {
					if (!ctx.hasUI || !await ctx.ui.confirm('Apply long-run preset to this directory?',
						'Use budget cycling in all modes, 30 contexts and a stall limit of 3. Keep your context threshold.')) return;
					const branch = refreshConfigBranch(ctx);
					saveOverrides(ctx, branch, 'directory', { cycleOnTasks: 'budget', cycleOnGoal: 'budget', cycleOnAuto: 'budget', maxIterations: '30', maxStalledIterations: '3' });
					pi.appendEntry(CONFIG_TYPE, { usesScopedSettings: true });
					applyScopedConfig(ctx);
					await configWrite;
					ctx.ui.notify('Ralph long-run preset applied.', 'info');
					return;
				}
				if (commandArgs[1] === 'checks') {
					try {
						const root = repoRoot(ctx.cwd);
						if (!root || !ctx.hasUI) throw new Error('Configuring scripts requires a Git repository and interactive UI.');
						const value = await ctx.ui.editor('Goal checks: JSON array of {id, argv, timeoutSec}; [] disables scripts',
							JSON.stringify(loadChecks(getAgentDir(), root), null, 2));
						if (value === undefined) return;
						const checks = parseChecks(JSON.parse(value));
						if (!await ctx.ui.confirm('Trust these goal checks?', `Working directory: ${root}\n${JSON.stringify(checks)}\nThese commands can execute changed project code at every goal claim.`)) return;
						await saveChecks(getAgentDir(), root, checks);
						ctx.ui.notify(`Saved ${checks.length} required goal checks for ${root}.`, 'info');
					} catch (error) { ctx.ui.notify(`Could not configure goal checks: ${error}`, 'warning'); }
					return;
				}
				await openConfig(ctx);
				return;
			}
			if (command === 'status') {
				const loopName =
					state?.mode === 'goal' ? 'Ralph goal loop' : state?.mode === 'auto' ? 'Ralph auto loop' : 'Ralph loop';
			const review = goalReviewStatus();
			// The session's rollover-limit progress: the current measurements
			// (`measureSessionHealth`). The "auto rollover disabled" note makes
			// explicit that the limits only trip the automatic trigger — a manual
			// /ralph rollover always works.
			const health = measureSessionHealth(ctx);
			const healthSegment = ` · session: file ${health.sizeMB.toFixed(1)}MB/${config.rollover.maxMB}MB · messages ${health.messages}/${config.rollover.maxMessages}${config.rollover.enabled ? '' : ' (auto rollover disabled)'}`;
				ctx.ui.notify(
					(!state?.enabled
					? `${loopName} is stopped${autoModeEnabled() ? (goalDraft ? ' · auto paused for draft' : ' · auto mode: on') : ''}`
					: state.blocked
						? `${loopName} is awaiting your decision: ${state.blockedItem ?? 'no question was recorded'}`
						: state.paused
							? pausedForDraft()
								? `${loopName} is paused for goal drafting — /ralph draft to review or /ralph resume to continue auto`
								: `${loopName} is paused — /ralph resume or type a message to continue`
						: state.cycleCheckpointing
							? state.cycleReason === 'completed-task'
								? `${loopName} is recording the completed task’s progress`
								: state.cycleReason === 'plan-updated'
									? `${loopName} is recording the updated plan`
									: state.cycleReason === 'phase-changed'
										? `${loopName} is finishing up after the goal phase change`
										: state.cycleReason === 'model-requested'
											? `${loopName} is finishing up before the requested fresh iteration`
											: `${loopName} is finishing up and recording todos for the next iteration`
								: state.stopRequested
									? `${loopName} will stop after the current iteration`
									: state.cycleQueued
										? `${loopName} is starting a fresh iteration`
										: `${loopName} is active${review ? ` · ${review}` : ''} · iteration ${state.iteration}/${state.maxIterations}${taskCount ? ` · task: ${taskCount.current}/${taskCount.total}${taskCount.done ? ' (done)' : ''} (iteration ${state.taskIteration})` : ''}${state.mode === 'goal' && goalState ? ` · goal: ${goalState}` : ''}${state.continuedFrom ? ` · continued from session ${state.continuedFrom.sessionId} (iteration ${state.continuedFrom.iteration} carried over)` : ''}`) + progressStatus(state) +
					// Shown in every loop-active state (paused, blocked, cycle boundary, and
					// running): the rollover limits are decided at the boundaries, where the
					// limits matter most.
					(state?.enabled ? healthSegment : ''),
					'info'
				);
				return;
			}
			// Only command contexts can reload Pi. Accept the internal handoff
			// after the recording turn, never as a manual reload or a backlog path.
			if (command === '--cycle-reload') {
				if (commandArgs.length === 1 && state?.enabled && state.reloadRequested &&
					state.cycleQueued && !state.cycleCheckpointing && state.cycleReason === 'model-requested') {
					await ctx.reload();
				}
				return;
			}
			if (command === 'reload') {
				ctx.ui.notify('Use Pi’s /reload when the agent is idle.', 'info');
				return;
			}
			if (command !== '' && !RALPH_COMMANDS.some(({ value }) => value === command)) {
				// The first non-subcommand argument is a backlog file for the home view.
				if (ctx.mode !== 'tui') {
					ctx.ui.notify(
						`Unknown subcommand "${commandArgs[0]}" — usage: ${RALPH_COMMAND_SUMMARY}`,
						'error'
					);
					return;
				}
				await openHome(ctx, commandArgs[0]);
				return;
			}
			if (command === '') {
				if (ctx.mode !== 'tui') {
					ctx.ui.notify(`Usage: ${RALPH_COMMAND_SUMMARY} (in TUI: bare /ralph opens Ralph Home)`, 'warning');
					return;
				}
				await openHome(ctx);
				return;
			}
			if (command === 'set-goal') {
				const setGoalArgs = parseSetGoalArgs(commandArgs.slice(1));
				if (!setGoalArgs) {
					ctx.ui.notify('Usage: /ralph set-goal <goal-file>', 'warning');
					return;
				}
				if (!ctx.isIdle()) {
					ctx.ui.notify('Wait for the current agent run to finish before setting the goal', 'warning');
					return;
				}
				const outcome = await setGoalFromFile(
					ctx.cwd,
					state,
					setGoalArgs,
					state?.enabled ? state.todoPath : autoTodoPath(ctx)
				);
				if (outcome.ok) workerTool.revalidatePaused();
				if (outcome.ok && goalDraft) setGoalDraft(ctx);
				ctx.ui.notify(outcome.message, outcome.level);
				return;
			}
			if (command === 'import') {
				const importArgs = parseImportArgs(commandArgs.slice(1));
				if (!importArgs) {
					ctx.ui.notify('Usage: /ralph import <file.md | session-id | ralph-file> [--category name] [--all | --goal] [--force] (quote paths containing spaces)', 'warning');
					return;
				}
				if (!ctx.isIdle()) {
					ctx.ui.notify('Wait for the current agent run to finish before importing a backlog', 'warning');
					return;
				}
				const isMarkdown = /\.md$/i.test(importArgs.input);
				if (isMarkdown && (importArgs.all || importArgs.goal)) {
					ctx.ui.notify('--all and --goal only apply to ralph-format sources (a session id or a .db/.ralph file), not Markdown', 'warning');
					return;
				}
				if (isMarkdown) {
					// Category: explicit --category wins; in TUI mode ask (suggested
					// from the file name; empty accepts the suggestion).
					let category = importArgs.category;
					if (category === undefined && ctx.mode === 'tui') {
						const answer = await ctx.ui.input('Category', suggestCategory(importArgs.input));
						if (answer === undefined) {
							ctx.ui.notify('Import cancelled', 'info');
							return;
						}
						category = answer.trim() === '' ? undefined : answer.trim();
					}
					const outcome = await importMarkdownBacklog(ctx.cwd, importArgs.input, autoTodoPath(ctx), {
						category,
						force: importArgs.force
					});
					if (!outcome.ok) {
						ctx.ui.notify(outcome.message, outcome.level);
						return;
					}
					workerTool.revalidatePaused();
					const counts = outcome.counts;
					const categoryNote = outcome.category ? ` in category "${outcome.category}"` : '';
					ctx.ui.notify(
						outcome.merged
							? `Merged ${outcome.merged.tasks} tasks${outcome.merged.logEntries ? ` and ${outcome.merged.logEntries} log entries` : ''} from ${importArgs.input} into ${outcome.outName}${categoryNote} (backlog now ${counts.open} open / ${counts.total} total). Start with: /ralph start`
							: `Imported ${counts.total} tasks (${counts.open} open) from ${importArgs.input} to ${outcome.outName}${categoryNote}. Start with: /ralph start`,
						'info'
					);
					return;
				}
				// Ralph-format source (session id or .db/.ralph file): preserve the
				// source tasks' categories unless --category stamps one.
				const tasks: 'none' | 'open' | 'all' = importArgs.goal ? 'none' : importArgs.all ? 'all' : 'open';
				const outcome = await importRalphBacklog(ctx.cwd, importArgs.input, autoTodoPath(ctx), {
					category: importArgs.category,
					force: importArgs.force,
					tasks,
					goal: !!importArgs.goal
				});
				if (!outcome.ok) {
					ctx.ui.notify(outcome.message, outcome.level);
					return;
				}
				workerTool.revalidatePaused();
				const counts = outcome.counts;
				const categoryNote = outcome.category ? ` in category "${outcome.category}"` : '';
				if (goalDraft && importArgs.goal) setGoalDraft(ctx);
				let what: string;
				if (outcome.merged) {
					const parts: string[] = [];
					if (outcome.merged.tasks > 0) parts.push(`${outcome.merged.tasks} task${outcome.merged.tasks === 1 ? '' : 's'}`);
					if (outcome.merged.logEntries > 0) parts.push(`${outcome.merged.logEntries} log entr${outcome.merged.logEntries === 1 ? 'y' : 'ies'}`);
					if (outcome.merged.goal) parts.push('the goal');
					what = parts.join(' and ');
				} else {
					what = `${counts.total} tasks (${counts.open} open)`;
				}
				ctx.ui.notify(`Imported ${what} from ${importArgs.input} into ${outcome.outName}${categoryNote} (backlog now ${counts.open} open / ${counts.total} total). Start with: /ralph start`, 'info');
				return;
			}
			if (command === 'new') {
				// /ralph new [--all]: start a fresh pi session whose ralph backlog is
				// a scoped copy of the current session's (goal + open tasks by
				// default, goal + all tasks with --all). Always works; it only moves
				// backlog data, never the loop state.
				let all = false;
				for (const arg of commandArgs.slice(1)) {
					if (arg === '--all') {
						if (all) {
							ctx.ui.notify('Usage: /ralph new [--all]', 'warning');
							return;
						}
						all = true;
					} else {
						ctx.ui.notify('Usage: /ralph new [--all]', 'warning');
						return;
					}
				}
				if (!ctx.isIdle()) {
					ctx.ui.notify('Wait for the current agent run to finish before starting a new session', 'warning');
					return;
				}
				// Build the cloned backlog in-memory here (plain data, safe across the
				// session replacement); it is written in setup(), which runs before the
				// new instance's session_start, so the new session simply has its file.
				const srcPath = autoTodoPath(ctx);
				let srcBacklog: Backlog | undefined;
				try {
					srcBacklog = Backlog.open(srcPath);
				} catch {
					srcBacklog = undefined; // no backlog yet: the new session starts clean
				}
				const fresh = Backlog.empty();
				if (srcBacklog) {
					fresh.mergeFrom(srcBacklog, { tasks: all ? 'all' : 'open', goal: true });
				}
				const counts = fresh.counts();
				const clonedGoal = fresh.goal();
				const parentSession = ctx.sessionManager.getSessionFile();
				const result = await ctx.newSession({
					parentSession,
					setup: async (sm) => {
						if (counts.total > 0 || clonedGoal) {
							fresh.save(join(getAgentDir(), AUTO_TODO_DIR, `${sm.getSessionId()}.db`));
						}
					},
					withSession: async (replacementCtx) => {
						const parts: string[] = [];
						if (counts.total > 0) parts.push(`${counts.open} open / ${counts.total} tasks`);
						if (clonedGoal) parts.push(`goal ${clonedGoal.status}`);
						replacementCtx.ui.notify(
							parts.length > 0
								? `New session: ${parts.join(', ')}. /ralph start to run it.`
								: 'New session started (no open tasks or goal to clone).',
							'info'
						);
					}
				});
				if (result.cancelled) {
					ctx.ui.notify('New session cancelled', 'info');
					return;
				}
				return;
			}
			if (command === 'rollover') {
				const rolloverArgs = commandArgs.slice(1);
				if (rolloverArgs.length > 1 || (rolloverArgs[0] !== undefined && rolloverArgs[0] !== '--now' && rolloverArgs[0] !== '--cancel')) {
					ctx.ui.notify('Usage: /ralph rollover [--now | --cancel]', 'warning');
					return;
				}
				if (rolloverArgs[0] === '--cancel') {
					if (!state?.enabled) {
						ctx.ui.notify('No active Ralph loop — nothing to cancel.', 'info');
						return;
					}
					if (!state.rolloverRequested) {
						ctx.ui.notify('No session rollover is scheduled.', 'info');
						return;
					}
					persistState({ ...state, rolloverRequested: false });
					updateStatus(ctx);
					ctx.ui.notify('Session rollover cancelled — the loop stays in this session.', 'info');
					return;
				}
				if (!state?.enabled) {
					ctx.ui.notify('No active Ralph loop — start one first (/ralph start).', 'warning');
					return;
				}
				if (rolloverArgs[0] === '--now') {
					await rolloverNow(ctx);
					return;
				}
				if (state.rolloverRequested) {
					ctx.ui.notify('A session rollover is already scheduled for the end of the current iteration.', 'info');
					return;
				}
				persistState({ ...state, rolloverRequested: true });
				updateStatus(ctx);
				ctx.ui.notify(
					'Session rollover scheduled: at the end of this iteration (after the recording turn) the loop moves to a new pi session — the backlog and the loop state (iteration count, category, pending decision) move, and the fresh iteration starts there. /ralph rollover --cancel to undo.',
					'info'
				);
				return;
			}
			const startFiles = parseStartFiles(commandArgs.slice(1));
			if (!startFiles) {
				ctx.ui.notify('Usage: /ralph start [--category name] [--goal]', 'warning');
				return;
			}
			await startLoop(ctx, startFiles);
		}
	});
}
