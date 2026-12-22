# Ralph goal loop — specification

## 1. Purpose

Extend the ralph-loop extension with a second loop mode — the **goal loop** —
for projects that start with one large goal and no task list (e.g. "rewrite
this app in a new framework"). The loop plans, executes, re-evaluates, and
only stops when the goal is verified complete and approved. The existing
**task loop** (finite backlog of small tasks) keeps working exactly as today.

Primary users: developers running long autonomous rewrites/builds with pi.
Boundary: this project changes only the ralph-loop extension in this
repository; the pi core is untouched.

## 2. Evidence and source of truth

- The current extension code in this repository: `index.ts` (loop engine,
  commands, tools), `backlog.ts` (the `Backlog` API over SQLite-backed ralph
  files; the legacy line-oriented text format is parsed only for
  auto-migration, in-memory baseline snapshots, and imports), `todos-view.ts`
  / `list-picker.ts` (TUI), the `prompts/` directory (the loop prompt
  templates, rendered by `prompt-template.ts`), and their tests.
- The pi extension SDK (tools, commands, events, `ctx.ui.custom` overlays).
- Unknown behaviour of the pi TUI/SDK must be verified against
  `/home/raymond/.npm-global/lib/node_modules/@earendil-works/pi-coding-agent/docs`
  before relying on it.

## 3. Scope

### In scope

- A **goal** (objective + acceptance criteria) stored in a ralph-format
  backlog: goal record with status, body, evidence, checkpoint.
- `/ralph start --goal`: the goal loop — planning → execution →
  re-evaluation → completion.
- `/ralph set-goal <file>`: set the backlog's goal from a file (the file's
  content is the goal; a leading H1 heading marker is stripped). Targets the active loop's backlog or the session's ralph file;
  replaces an open goal, refuses claimed/done goals.
- A `ralph_goal` tool: `draft`, `propose`, `show`, `checkpoint`, `complete`,
  `withdraw` — separate from `ralph_todo`.
- User approval gate for goal completion, reusing the existing decision
  workflow (`blockLoop` / `ralph_request_decision` pattern).
- Bare `/ralph` opens the terminal dashboard above the goal and lists.
  It shows session state, context usage and threshold, cycling, DND,
  automatic rollover and active iteration/stall counts. Press `p` to pause
  or resume when available. A pending decision still requires review.
  `/ralph <file>` browses that backlog without the session dashboard or `p` shortcut.
  Press `c` for settings, Esc to return to the same selection, or `?` for help.
- Status line shows loop mode and goal state.

### Explicitly out of scope

- Running two loops at once (the single-active-loop invariant stays).
- Multiple goals per backlog (exactly one goal per backlog file).
- Model-initiated edits to the goal text (the goal is the user's contract;
  only the user edits it, via the GUI or the file).
- Approving goal completion from the GUI (approval happens in chat, where
  the blocked loop already talks to the user).
- Any change to task-loop behaviour, prompts, or file format for files
  without a goal.

Changing an out-of-scope item requires the user's explicit approval via the
Ralph decision workflow.

## 4. Target architecture

- **One engine, two policies.** `RalphState` gains `mode: 'tasks' | 'goal'`
  (default `'tasks'`; persisted old sessions normalize to it). All shared
  machinery — context cycle, checkpoints, pause/stop/block, abort
  detection, decisions, `maxIterations` — stays single-implemented. Only
  start validation, the done check, cycle triggers, and prompts branch on
  mode.
- **The goal lives in the backlog file.** The on-disk format is a SQLite
  database (marker table `ralph_schema(name='ralph', version=4)`); the
  extension marks the format — `.db` is the SQLite database, the legacy
  `.ralph` name is the line-oriented text format (v1/v2, M/G/T/B/D/C/L
  records), parsed only for auto-migration of old files (opening one writes
  a `.db` file and removes the text file), in-memory baseline snapshots
  (`render()`), and ralph-format file imports. Access is name-tolerant:
  `Backlog.open` falls back to the format sibling (`.ralph` ↔ `.db`), and the
  extension remaps a persisted loop state's `todoPath` (and the `/ralph`
  home view's candidates) to the existing sibling, so loops started before
  the migration keep operating on the migrated file. File states:
  `open` → `claimed` → `done`, plus `claimed` → `open` (withdraw). `Backlog` API: `goal()`, `setGoal(body)`,
  `deleteGoal()`, `claimGoal(evidence)`, `confirmGoal()`,
  `withdrawGoal(note)`, `setGoalCheckpoint(note, iteration)`.
- **`ralph_goal` tool** targets the active loop's backlog, else the
  session's ralph file. While idle or running auto without an open or claimed goal,
  `draft` previews the objective, criteria count and review command for chat
  refinement. For goal creation, guide the model to propose once questions
  are resolved. Draft-only requests and dismissed reviews stay in chat
  until the user asks for review. `show` reads the full draft if present,
  otherwise the saved goal. `propose` and `/ralph draft`
  offer editing and explicit confirmation. In the terminal, a full-screen
  themed background hides the transcript behind a centered, scrollable
  Markdown review. Actions stay visible at any scroll position. Y confirms,
  E edits and returns to review, N/Esc keeps the draft for chat. C or a
  click on the pinned Commit policy cycles milestone → task → manual,
  starting from the configured policy. Keep the selection across edits,
  discard it on cancellation, and apply it only to the confirmed goal loop.
  Reload and unrelated settings changes preserve the loop policy without
  changing defaults. Enter alone never starts a goal. RPC uses the native
  editor and confirmation with the configured policy.
  Esc in the editor keeps the previous draft; declining confirmation keeps
  submitted edits. Display formatting never changes the goal text.
  Keep the draft text and chat-refinement flag in a Pi session entry,
  not the backlog. Reload and resume restore the current branch's preview
  without restoring confirmation. `/ralph draft discard` and saving a goal
  clear it durably. On branches without draft entries, an explicit
  `/ralph draft` may recover draft text from the last successful draft or
  proposal tool result. Never infer consent from historical messages.
  A switch previews open tasks and keeps the Auto mode setting. Saving a
  draft or returning from review to chat pauses auto work without changing
  the backlog. While drafting, input is chat, not a resume instruction.
  Restore the draft pause on reload. Don't arm auto or queue a budget
  handoff during refinement. Explicit resume returns to auto work.
- **Follow-up after approval.** Only a confirmed follow-up replaces a `done`
  goal. In the same atomic save, archive the approved goal, receipt, evidence,
  completed tasks and their logs in SQLite `goal_history`, and create the new
  `open` goal. Archive rows are read-only (Home **H**, newest first) and excluded
  from the active plan, numbering and counts. Keep any open tasks, checkpoints
  and linked logs; preview them before confirmation. With none, start in
  planning at 0/0. A first proposal without a prior goal keeps all tasks.
  Only a confirmed proposal can start the goal loop, at settle for a tool
  call or directly for the idle user command. Check for aborts and
  intervening loop, backlog or commit policy changes. Never
  switch a blocked, stopping or cycling loop. Model proposals during a
  pause require the current draft pause. The idle user can also reopen a
  saved draft from an ordinary auto pause with `/ralph draft`, without
  resuming work. Returning to chat makes it a draft pause. No authorization
  survives a reload. Other mutations require an active goal loop. Both
  tools serialize writes per backlog.
- **GUI:** the popup machinery (popup box, form, confirm, input/reason,
  body editor, footer layout) is extracted from `todos-view.ts` into a
  shared view kit. The home/list views and all popups use Pi's
  `tui.select.*` and `tui.input.*` actions (injected host keybindings) for
  arrows, paging, confirmation, Tab and cancellation, not raw terminal-byte
  comparisons. Shift+Tab uses Pi's key parser; literal j/k shortcuts remain.
  Modern terminal encodings and remapped navigation keys therefore work.
  A new `ralph-home.ts` (home view) is built on the kit;
  `list-picker.ts` is deleted. `TodosView` (task list) is unchanged and
  gains no goal functionality.
- TypeScript, bun runtime, `bun test`; no new dependencies.

## 5. Domain and lifecycle rules

- Goal state machine: `open` → (claim: requires **no open tasks** + evidence
  note) → `claimed` → (user `/ralph approve`) → `done`; `claimed` → (withdraw: note
  becomes the goal checkpoint) → `open`. Invalid transitions throw.
- **Planning vs re-evaluation** (both are "goal open, no open tasks"): zero
  tasks in the backlog = planning iteration; tasks exist but none open =
  re-evaluation iteration.
- **Fresh review:** `ralph_goal complete` requires an iteration that started
  in re-evaluation, even without configured checks. Finishing the final task
  during planning, execution or recording does not qualify. An early claim
  leaves the goal open. Finish recording and stop; the normal phase change
  starts review in a fresh context. With all tasks done, distinguish
  `goal review pending` from `reviewing goal` in the status bar. Recording,
  pauses and waiting for user approval take precedence.
- **Initial plan:** start execution in the same context under both policies.
  With open work and budget left, a clean stop after planning earns one
  continuation. An empty follow-up pauses. Keep a fresh context for review.
- **Cycle triggers (goal mode, `cycleOn: "task"`):** a task completed
  (existing completed-task cycle), the plan grew after initial planning
  (new open task ids in the baseline diff, no completions → `plan-updated`
  cycle with a checkpoint-only recording turn), or the iteration
  ended cleanly (last assistant message `stopReason: "stop"`) with the goal
  still open and open work tasks remaining → `iteration-ended` cycle with
  a finish-up recording turn. The last trigger covers deliberately
  never-completing tasks ("run until stopped"): without it the loop idles
  forever, because completion, plan growth, and the context budget never
  fire for a permanent task. It requires the run to have made at least one
  **non-ralph** tool call (actual work): ralph tools manage the loop, not
  the job, and a turn that only listed or checkpointed the backlog — or
  called no tool at all (a stuck or confused model) — made no progress on
  the goal, so cycling it would only start another empty iteration (session
  01a0c340: 20+ empty iterations cycled in four minutes). An errored or
  truncated run does not cycle.
- **Stall:** a goal-mode turn that ends with no plan growth, no completion,
  and the goal still open stops the loop with a clear notification. This
  includes the no-work case: a cleanly ended turn with open work tasks but
  no non-ralph tool call stops the loop instead of queueing an
  `iteration-ended` cycle. The auto loop stalls the same way: a cleanly
  ended turn with open work tasks but no non-ralph tool call stops it
  instead of queueing an `iteration-ended` cycle.
- The loop stops when the goal is `done` in the file.
- The model is read-only on the goal body; it may only change goal
  state through `ralph_goal` with its enforced preconditions.
- Checkpoints: task iterations checkpoint the task (existing); task-less
  iterations (planning/re-evaluation) checkpoint the goal via
  `ralph_goal checkpoint`.
- **Checkpoint cap.** The config `checkpointCapChars` (default `600`, `0`
  disables, in `/ralph config`) bounds the per-iteration cost of checkpoint
  notes. Checkpoints are re-injected on later iterations, so over the cap the
  checkpoint tool result asks the model to re-record a condensed one (the
  stored note is never truncated — no destructive caps), and the injected
  copies — the goal block of every goal-loop prompt and the progress summary
  at cycles — are cut on a word boundary with a pointer to the full note
  (`ralph_goal show`, `ralph_todo` task details, which stay uncapped on
  demand). The progress summary also omits checkpoints on done tasks: the
  completion log entry supersedes them.

## 6. Authorization and security

- Goal completion always requires **user approval**: `ralph_goal complete`
  claims the goal, blocks the loop with the evidence, and terminates the turn.
  The user can accept the claim with `/ralph approve` or reply with what is
  missing so the model can call `ralph_goal withdraw`. No model tool can approve.
- Do Not Disturb rejects every new work decision request without pausing the
  loop or replacing an existing pending decision. Ralph uses the available
  evidence to choose and verify an authorized approach to the current task
  instead of deferring it. It looks for alternatives before reporting a
  blocker. Goal approval is unchanged.
- No secrets or credentials may appear in goal evidence, checkpoints, or
  completion log entries.

## 7. User journeys and acceptance criteria

1. **New project, giant goal.** User sets the goal in the session backlog
   (e.g. `/ralph set-goal <file>` or the home view's `A`), reviews/edits it,
   runs `/ralph start --goal`.
   Acceptance: the first iteration decomposes the goal into small ordered
   tasks and begins execution without a mandatory context cut;
   when the plan is exhausted the loop re-evaluates the goal against the
   repository; the loop stops only after verified, approved completion.
2. **Claim and approval.** All criteria pass; the model runs full
   verification, calls `ralph_goal complete` with evidence. Acceptance: the
   loop pauses with the evidence; `/ralph approve` ends the loop with
   the goal `done`; rejecting returns the goal to
   `open` with the rejection as the next step and the loop continues.
3. **GUI.** User runs bare `/ralph`. Acceptance: the home view shows the
   goal (status-colored, expandable) and the lists with counts; `A`
   add/edits the goal, `D` deletes it, `S` starts the goal loop, enter on a
   list opens the task view; `/ralph <file>` opens the same view on that file.
   Show open tasks and one completed count by default. H toggles history
   newest first. Keep original task numbers, expansion and reopening;
   J/K move open tasks past hidden completions.
4. **Existing task workflow.** Acceptance: `/ralph start` (task mode),
   categories, imports, pause/stop/resume, decisions, and the task prompts
   behave exactly as before; backlogs without a goal parse and render
   byte-identically to today.

## 8. Quality, accessibility, privacy, and operations

- Quality commands: `bun test` (all suites: `backlog.test.ts`,
  `index.test.ts`, `todos-view.test.ts`, `index.e2e.test.ts`).
- The view-kit extraction must cause **no snapshot drift** in the existing
  `todos-view.test.ts`.
- TUI text stays single-line-per-row where the current views do, uses the
  existing theme (dim/accent/bold), and footer key hints follow the current
  convention (uppercase = goal ops, lowercase = list/task ops).
- No independent network clients or secret storage. Opt-in worker calls use the host's configured Pi model registry (`pi-ai` is a host peer); tests use only a local mock endpoint. Do not send sensitive material to workers.

### Delegation (opt-in addendum)

- The [worker design](docs/subagent-design.md) defines dispatch, limits, isolation, recovery, staged verification and measurements. See [the tool reference](docs/ralph-backlog.md#delegation-ralph_delegate-opt-in) for configuration and usage.
- Keep existing task, auto and goal modes. A user grant through the Workers tab (Session, Directory or Global) enables `ralph_delegate`. Patch production and parallel workers each need a separate opt-in. No grant means no delegation in the active tool set or prompts.
- With delegation enabled, ordinary chat supports all permitted worker roles without a backlog. During pending decisions, goal approval and pauses allow read-only delegation and tool-free follow-ups. Scope changes invalidate outstanding work. Active work turns still enforce task and phase checks. Standalone starts share a separate session allowance under the same configured cap.
- Only the parent owns task selection and completion, verification, decisions, commits, context policy and goal claims. Only the user approves. `maxIterations` counts parent contexts, not worker launches. Worker activity alone is not progress. Enforce optional per-task/phase launch limits (unlimited by default), a per-session concurrency cap and per-worker deadlines, not a financial or token budget.
- Each admission owns an isolated Pi session. Save it locally with a persistent parent; keep it ephemeral with `--no-session`. Restoring history grants no permissions and runs no tools. An explicit follow-up is a new, charged, tool-free worker. In the TUI, `/ralph workers` lists and previews sessions; Alt+W opens a session directly. User steering belongs only to the selected running worker and cannot grant tools, restart a worker or extend its deadline. Never send the worker transcript or hidden reasoning to the parent.
- Worker contexts cannot recurse or control parent loop state. When Pi has `codemode` active, use Pi’s QuickJS sandbox with only the worker’s own permitted tools and a worker-local store, never the parent catalog or model credentials. Shell access is off by default. Only implementation workers with the separate Allow worker bash grant and an active parent bash may run foreground commands through Pi. Their private starting directory is not a sandbox. Permissions fail closed. Implementation batches check declared dependencies and conflicts, isolate changes and require ordered inspection, explicit parent acceptance and integrated verification. Unused candidates expire at interruptions; preserve applied edits and open work.

## 9. Definition of done for every Ralph iteration

A task is complete only when it implements one coherent vertical slice, has
focused tests, passes `bun test` in full, updates the backlog completion
log with evidence (changed paths, commands, results), and contains no
unrelated changes or secrets.

## 10. Release gates

- All backlog tasks complete, including the end-to-end goal loop test.
- The existing task-loop e2e still passes (no regression).
- The user has reviewed the home GUI and the approval flow in a real
  session before the work is considered releasable.

## 11. Cycle compaction and completion summaries

Long runs must not accumulate finished iterations in the TUI or the model
context. The current iteration stays fully visible and intact everywhere
(the user watches the agent work). When an iteration finishes and the loop
cycles, the finished iteration is hidden from the TUI and the model context
in one deterministic step — when **compaction mode** is enabled (config
`compactionMode`, default `true`, toggleable in `/ralph config`).

- **Cycle compaction.** With compaction mode on, when a fresh iteration
  starts (`startFreshIteration`), the loop calls `ctx.compact()` and supplies
  the compaction result itself via the `session_before_compact` hook
  (`details.source === 'ralph-loop'`, `fromHook: true`). Pi records the
  compaction entry, re-renders the TUI from the cut point, and makes **no LLM
  call** — there is no "compact action". The cut point (`firstKeptEntryId`)
  is the latest recording instruction or user message (including typed
  resumes and older sessions), so the retained tail is the small, informative recording
  turn; the fallback is pi's prepared cut point. With compaction mode off,
  no compaction is attempted: the finished iteration stays visible in the TUI
  and the summary/boundary/prompt messages are sent directly.
- **Compaction summary text.** The compaction entry's summary is the
  completion summary (below); when nothing is completed yet it is a fallback
  note naming the cycle reason. The TUI shows it as the collapsed
  `[compaction]` box (tab to expand).
- **Fresh iteration.** Only after the compaction settles (or fails) does the
  loop send, in order: the completion-summary custom message (`display: true`,
  when the loop has completions or checkpoints yet), the context-boundary marker
  (`display: false`), and the iteration prompt. The summary deliberately lands
  **before** the boundary: the context-boundary slice (below) drops it from
  the model context, so the model checks its own progress with the
  ralph_todo/ralph_goal tools instead of being fed a summary. An aborted
  compaction (user Escape) starts no new turn; expected gate failures (below)
  proceed without the TUI clear — the boundary marker still keeps the model
  context clean.
- **Completion summary.** Scoped to the current loop: re-derived by diffing
  the backlog against the snapshot taken when the loop started (retained in
  the loop state as the `loopStart` compact snapshot, never cycled like the
  per-iteration `baseline`). It
  lists the tasks completed in this loop (task number, title, and the
  completion log entries added in this loop; completions without a new log
  entry are listed as such) and the task and goal checkpoints made or changed
  in this loop. Tasks completed before the loop started stay out. It is the
  compaction summary text and the visible custom message at the start of each
  fresh iteration (before the boundary marker); the first iteration sends no
  summary. No summary is sent when the loop has no completions or checkpoints
  yet.
- **Compact state snapshots.** The loop state never persists the rendered
  backlog text. The full render can run to hundreds of KB and grows over the
  loop's lifetime, and the session file is append-only and re-read on every
  resume — a long loop used to accumulate tens of MB of near-duplicate
  snapshots. Instead, `RalphState` carries `baseline: BaselineSnapshot`
  (re-captured every cycle) and `loopStart: LoopStartSnapshot` (captured once
  at loop start): task-id sets (open in scope, done overall), the in-scope
  completed count, the goal phase, and — for `loopStart` — the highest
  completion-log entry id, the non-null task checkpoints, and the goal
  checkpoint. Every diff check re-reads the "after" side from disk. Legacy
  state entries that still carry the full-text `loopStartTodo`/`baselineTodo`
  fields are migrated to the compact form at restore (only the last state
  entry is normalized, so the history is never re-parsed).
- **Model context.** After the cycle the model context is
  `[compactionSummary, retained tail, summary, boundary, prompt, …]`; the
  existing context-boundary slice drops everything before the boundary —
  including the completion summary — so the model sees only the current
  iteration. System messages are the exception: the slice keeps them. Since
  pi 0.86 the request's tool loadout is declared as transcript deltas on
  system messages (`toolsAdded`/`toolsRemoved`), and the provider rebuilds
  the request's `tools` by replaying them; the initial declaration sits at
  the head of the transcript, before any boundary. Slicing it out left the
  fresh iteration with no callable tools while `declareToolChanges` saw no
  delta (it diffs against the full transcript) and never re-declared them
  (session 01a0c39d: the model stopped every fresh iteration without a
  single tool call). The kept system messages replay idempotently — prompt
  section patches re-apply to the same values, and tool deltas replay in
  order to the current loadout.
- **The keepRecentTokens gate.** pi refuses to prepare a compaction when less
  than `compaction.keepRecentTokens` (settings.json, default 20000) of content
  would be discarded. A gated cycle degrades gracefully: the finished
  iteration stays visible in the TUI, the model context is still clean, and
  the next cycle's window includes it. The extension notifies **once per
  loop** when a cycle compaction is actually refused ("Nothing to
  compact"), suggesting `"compaction": { "keepRecentTokens": 1000 }` to hide
  every cycle — there is no speculative warning at loop start.
- **Config migration.** Saved configs without `compactionMode` (session
  entries and `.pi/ralph-loop.json` from older versions) normalize to the
  default (`true`); legacy single-threshold configs migrate the same way.
- **Config storage.** Settings are saved in the global store
  `<agent dir>/ralph/config.json` with a `defaults` section (the normal
  config for directories without their own settings) and a `dirs` section
  keyed by directory and — for git repositories — by branch (the
  `"default"` key serves non-git directories and is the per-directory
  fallback when a branch has no entry of its own). Load order: the
  directory's `dirs` entry, then the project's `.pi/ralph-loop.json`
  (legacy: still read, no longer written — the directory's own older
  setting beats the defaults section), then `defaults`, then the built-in
  defaults. Session start notifies while a legacy project file exists —
  either in use (re-save with `/ralph config`, then delete) or shadowed by
  a store entry (can be deleted) — so the files work their way out.
  `/ralph config` and Home’s `c` open the same settings. Tab / Shift+Tab
  cycle through All, Loop, Context, Cycling and Rollover. Changes save
  immediately. The "Save to" row switches between
  the current directory's entry (per branch in git repositories) and the
  global `defaults` section, and the other rows show the selected source's
  values. A defaults edit applies to the running session as well when the
  current directory has no setting of its own (it resolves from the
  defaults); it never creates a `dirs` entry.
- **Audit trail.** The session file stays append-only: finished iterations
  remain in `getBranch()` (and in `/tree`), only the compaction-aware context
  (`buildContextEntries`, what the TUI renders) drops them.
- **No interference.** User-initiated (`/compact`) and automatic pi
  compactions run their default LLM path: the `session_before_compact` handler
  only acts while a cycle compaction is pending, and clears the pending
  state on failure so it cannot leak into an unrelated compaction.
- Acceptance: within an iteration the TUI and the model receive full content;
  with compaction mode on, after a cycle the TUI context and the fresh
  iteration's model request contain the completion summary and none of the
  previous iteration's content, and the compaction entry is extension-provided
  (`fromHook`, `details.source`); with compaction mode off, no compaction is
  attempted and the finished iteration stays visible; the first iteration is
  never compacted; a gated or aborted compaction never stalls the loop.

## 12. Loop consolidation: one backlog tool, one cycle policy

The detailed spec is `docs/consolidation-spec.md`; the user-facing reference
is `docs/ralph-backlog.md`. The consolidation collapsed the parallel
task/goal/auto code paths to one loop with two orthogonal axes.

- **One backlog tool: `ralph_todo`.** `ralph_auto` is deleted; the auto loop
  uses `ralph_todo` (the per-session auto backlog). Default lists return
  counts and open tasks only, including when completions lack notes. The
  collapsed chat preview shows counts and the selected or next task;
  expanding shows the full result. The project's `TODO.ralph`
  is gone: every loop and idle read targets the session's ralph file
  (`<session-id>.db` in the global agent directory) — the active loop's
  backlog when a loop is running. Scope for
  task-numbered actions: the active loop's category — except the auto loop,
  which is unscoped (all lists, one global numbering). Arming rule: idle +
  `autoMode: "on"` + mutating action (`add`, `add-many`,
  `update`, `complete`) → `setupAutoLoop()` first, then execute. The auto tool
  set (`ralph_todo` + `ralph_cycle`) is pre-activated at session start when
  auto mode is "on" (cache-neutral arming). `next` skips `Findings: `
  reference entries (the session backlog is the only backlog).
- **Commit policy: `commitPolicy`.** Independent of cycling. New configurations
  use `milestone`: group related verified work and commit locally before a
  handoff or stop. Existing settings and sessions default to `task` (one
  commit per verified task). With `manual` leave staging and commits to the
  user. All policies retain per-task logs and forbid pushes.
- **Cycle policy: `cycleOn`.** Per loop mode, each `"task"` | `"budget"`
  (new configurations default to `"budget"` in all modes), configurable
  per mode in `/ralph config`, captured into `RalphState` at loop start.
  Legacy single values migrate: `"task"`/`"budget"` → all modes, `"default"`
  (or missing) → legacy defaults (task/goal: `"task"`, auto: `"budget"`).
  `"task"`: cycle after every completed task (goal: also on later plan growth).
  `"budget"`: work task after task; cycle at the context budget and, for
  goals, when entering or leaving review so a finished plan with headroom
  reaches the re-evaluation prompt instead of stalling. **Clean iteration
  end:** a clean `stop` at the end of the iteration without a completed
  task, with open work tasks remaining, also cycles (`iteration-ended`) —
  for the goal loop under `"task"` (a never-completing task, "run until
  stopped"), and for the auto loop under either policy (a task that does
  not fit in one iteration: the model commits verified work, checkpoints
  the remainder, and stops per the iteration prompt's closing step —
  session 01a1b08f, where such a stop idled the loop until the user typed
  "continue"). It requires the run to have made at least one **non-ralph**
  tool call (actual work); a no-work stop stalls the loop with a clear
  notice instead of spinning. An errored or truncated run does not cycle.
  Stop conditions are
  policy-independent (task: empty backlog; goal: goal done; auto: never on an
  empty backlog). Under `"budget"` a completion that leaves open work sends a
  continue nudge instead of cycling (the same context continues — cheaper
  than a fresh one).
- **Human input is not an iteration boundary.** The stable loop guardrail
  tells models to answer human questions, apply any new direction, and resume
  work in the same context. Some models resume naturally; others answer and
  stop (session 01a1cb75: Sol's answers about build speed and Linux packaging
  triggered premature finish-ups). Non-extension input during an active,
  unblocked iteration grants one same-context continuation at a clean settle
  if work remains, before the `iteration-ended`/no-work-stall fallback. This
  allowance survives low-level run starts (queued follow-ups drain before
  settle), is consumed at every settle, and is not re-armed by the nudge.
  Real boundaries (completion, plan/phase change, budget, requested cycle),
  stops, aborts, errors and blocked decisions still win. Empty auto backlogs
  do not invent work. Human input during recording does not grant a work
  continuation; paused-loop resume and decision-reply handling are unchanged.
- **Recording turns.** Two, not four: `completed-task`/`plan-updated` (task
  policy) send the completion/plan recording prompt; `context-limit`/
  `phase-changed`/`iteration-ended` send one merged finish-up prompt (wrap
  up, completion log
  entries, policy-permitted local commits of finished work only, record remaining work as
  todos; the auto loop adds the findings layer). The old
  mid-task `contextCheckpointPrompt` is kept only for task-less goal
  iterations (planning/re-evaluation checkpoint the goal via
  `ralph_goal checkpoint`) and Markdown backlogs.
- **Queued instructions.** Use triggering custom messages for automated
  steers and follow-ups. Pi sends their content to the model as user-role
  text but never restores it into the editable input on Escape or dequeue.
  Leave genuine queued user text and drafts alone. If dequeue removes an
  undelivered recording instruction, a clean settle starts the recording
  turn before cutting context. Escape still pauses until resume.
- **Finish-up watchdog.** The finish-up recording prompt stops the model by
  instruction only, and a goal-driven model can keep working past it (session
  01a1bfcf: ~6 minutes of diagnostics after the mid-turn steer — the user had
  to abort and ask "did you see the finish up message?"). The watchdog counts
  non-ralph (work) tool calls after the recording prompt is delivered: within
  the configured `finishUpWorkToolLimit` (default 6, `/ralph config`) the
  model may commit and check state; the exhausted allowance steers one
  reminder (`prompts/finish-up-reminder.md`); one further work tool call
  **after reminder delivery** aborts
  the run, and the settle delivers the recording prompt as a fresh run (the
  abort suppresses pi's queued continuations, so the prompt is not re-queued at
  abort time — the same two-step semantics as the loop-escape enforcement:
  intercept, then force). The watchdog is gated on the live state
  (`cycleQueued` + `cycleCheckpointing`), re-opens whenever a recording prompt
  is delivered, and stays silent on a run the user already aborted. Both
  phases wait for Pi's matching `message_end`: sibling calls already in
  flight when a message is enqueued do not count against it.
- **Auto-loop checkpoint handoff.** Auto loops started with the checkpoint
  handoff (`RalphState.checkpointHandoff`, set at loop start) record the
  in-progress task's progress in its checkpoint field instead of rewriting
  its body: the finish-up checkpoints the in-progress task (the body stays
  the task definition), and the fresh iteration's context note points at the
  checkpoint (`next` and the task details show it). `ralph_todo checkpoint`
  is available in the auto loop (it records in-task progress without ending
  the iteration). Restored loops started before the handoff keep the
  body-rewrite handoff for the rest of the run (the flag is absent from
  their persisted state).
- Quality bar unchanged: `bun test` in full (all suites).

## 13. Model-requested cycles and boundary reloads (`ralph_cycle`)

A `ralph_cycle` tool lets the model force the cycle boundary now, and —
with `reload: true` — reload the pi extensions at that boundary.

- **Tool: `ralph_cycle { note: string, reload?: boolean }`.** `note` is
  required (why: the stuck pattern being broken, or the runtime change being
  applied); it is carried into the recording prompt and the fresh iteration's
  prompt. Part of `RALPH_TOOL_NAMES` (pre-activated
  at session start in auto mode, so it is callable before a loop is armed —
  activation stays at session start, keeping arming cache-neutral).
- **Two model-driven uses.** (1) After changing extension/runtime code:
  `reload: true` queues the extension reload at the cycle boundary. (2)
  An escape hatch when the model notices it is looping (repeating the same
  failing approach): the finish-up recording turn forces an honest checkpoint
  of what was tried, and the fresh context starts without the stuck pattern.
- **The reload lands after the context cut.** The cycle runs the
  progress-recording turn first; when it settles with `reloadRequested`, the
  settle handler persists the durable "recording done, iteration pending"
  marker (`cycleQueued` without `cycleCheckpointing`) and dispatches
  `/ralph reload` (the session is idle at settle, so the command runs now).
  The reloaded instance's `session_start` sees the marker and continues the
  cycle (`startFreshIteration`: compaction when enabled, boundary marker,
  fresh iteration prompt) on the new code. The first post-reload model
  request is the fresh iteration's — small, boundary-sliced context — so the
  reload never re-sends the finished iteration's long context with a cold
  prefix. Without `reload`, the settle handler starts the fresh iteration
  directly, as before.
- **`/ralph reload` subcommand.** The `ctx.reload()` entrypoint (the same
  flow as `/reload`); manual use plus the dispatch target of the queued
  boundary reload. The handler treats the reload as terminal (code after
  `await ctx.reload()` still runs from the pre-reload version).
- **No active loop.** The tool fails with a `/ralph start` pointer — except
  the auto-mode case: `autoMode: "on"` arms the auto loop first (`armAutoLoop`,
  the same explicit-action-supersedes-stop semantics as a `ralph_todo`
  mutation), then cycles. No open tasks are required: the cycle note
  carries the reason the fresh iteration moves on, and the recording turn
  can record tasks for it. A corrupt backlog fails the arming (nothing
  persisted).
- **Guards.** A pending cycle (`cycleQueued`) or a requested stop
  (`stopRequested`) refuses the call. Each cycle costs a recording turn
  and one iteration of `maxIterations` (the tool warns on the final one).
  `stopLoop` and `blockLoop` clear the pending `reloadRequested` flag so a
  dropped cycle cannot leak a reload into a later, unrelated cycle.
- **State.** `RalphState` gains `cycleNote?` (descriptive; only read while
  the `model-requested` reason is active) and `reloadRequested?` (action
  flag; cleared by `startFreshIteration` when the cycle runs). The
  `model-requested` cycle reuses the finish-up recording prompt (new
  opening carrying the note) and the existing settle → `startFreshIteration`
  path; the fresh iteration prompt gets a `model-requested` context note.

## 14. Cross-session handoff: `/ralph import` (ralph sources) and `/ralph new`

A session's ralph backlog is per-session (`<session-id>.db` in the global
agent directory), so an open task cannot be picked up by a plain new session.
Two commands move backlog data across sessions without changing the session
model (no shared/project backlog, no loop-state cloning):

- **`/ralph import <session-id | ralph-file>`** extends the existing
  Markdown import with ralph-format sources. The argument is a session id
  (full, or a unique prefix of an existing `<agent dir>/ralph/<id>.db`) or a
  ralph-format file path (`.db`, or legacy `.ralph`, auto-migrated by
  `Backlog.open`). It merges the selected subset into the **current**
  session's ralph file and does nothing else (no loop state, no auto-start).
  Selection: open tasks by default; `--all` for every task (open and
  completed, with their completion log entries); `--goal` for the goal only.
  `--all`/`--goal` are mutually exclusive and only apply to ralph sources
  (a `.md` input with either is a usage error). Categories are preserved
  from the source unless `--category` stamps one. The resolved source path is
  recorded as an import source, so the same source is not imported twice
  (`--force` re-imports it and, for `--goal`, overwrites an existing goal);
  `import --goal` into a backlog that already has a goal is refused without
  `--force`.
- **`/ralph new [--all]`** starts a fresh pi session whose ralph backlog is a
  scoped copy of the current session's: goal + open tasks by default, goal +
  all tasks with `--all`. It always works (no active loop required; a missing
  or empty backlog yields a clean session with no file). It moves backlog data
  only — never `RalphState` — so the new session simply has its `<session-id>.db`
  ready and the user runs `/ralph start` there. The original session's backlog
  is left untouched.
- **Mechanism.** `Backlog.mergeFrom(other, { category?, tasks?, goal? })`
  drives the selection: `tasks` is `'all'` (default) | `'open'` | `'none'`,
  `goal` copies the source goal verbatim via a raw `setGoalRecord` (bypassing
  the goal state machine, so any status is copied), and an omitted `category`
  preserves each task's own category (a given one stamps all). Completion log
  entries are copied only for the tasks that were copied. `/ralph new` builds
  the clone in-memory (plain data, safe across the session replacement) and
  writes it in `ctx.newSession({ parentSession, setup, withSession })`'s
  `setup(sm)`, which runs before the new instance's `session_start`, so the
  new session's file exists before it starts; `withSession` only notifies.
  No new dependencies; `bun test` in full is the quality gate.

## Session rollover (addendum)

### ## 1. Purpose

Long-running Ralph sessions accumulate an ever-growing, append-only pi session
file (the TUI re-does the whole transcript on every render and resume, so a
multi-hundred-MB session slows the UI down). The loop must be able to move
itself into a **fresh pi session** at a **cycle boundary** — the one point
where the loop's state is fully settled (work committed, recording turn done,
backlog persisted) — without losing any ralph state. The old session remains
as a read-only archive that the model can consult.

## 2. What moves

- **Backlog**: the session's ralph file (`<agent dir>/ralph/<session-id>.db`)
  is copied *wholesale* into the new session's ralph file (tasks, goal,
  completion log, checkpoints, source records). The old session's file path is
  recorded as a **source** of the new backlog (`Backlog.addSource`) — the
  lineage (chains survive: A → B → C lists A and B) and the guard against a
  later double import of the old session's backlog.
- **Loop state** (`RalphState`, carried as a `STATE_TYPE` entry written in
  `withSession`): `mode`, `category`, `iteration` (the `maxIterations` budget
  continues across sessions), `taskIteration`/`taskNumber`, `blocked` /
  `blockedItem`, `cycleOn`, thresholds. `loopStart`/`baseline` are
  re-snapshotted from the on-disk backlog at the boundary (they are diff
  inputs, not history). New field `continuedFrom: { sessionId, sessionPath,
  iteration }` records the lineage (surfaced in the status bar and
  `/ralph status`, never rendered into the iteration prompt).
- **Model selection**: the old session's model and thinking (reasoning)
  level are captured before the switch, recorded on the new session's branch
  as `model_change` / `thinking_level_change` entries (in `setup`), and
  applied to the live runtime by the new instance's `session_start` (the
  host re-issues it after `setup`, before the fresh iteration's first turn)
  — a fresh session otherwise resolves its model from the configured
  defaults.
- **Config**: per-directory/global settings already travel (same directory,
  global store); the session file's settings win in the new session as usual.
- **Audit**: the loop is *handed off, not stopped*: the old session's last
  state entry is a terminal one (`enabled: false`, pending cycle fields
  cleared) so a later resume of the old session cannot re-run the loop
  (double loop). A cancelled switch restores the previous state exactly.

## 3. Triggers (all at cycle boundaries only — never mid-turn)

- **Manual, scheduled**: `/ralph rollover` (active loop required) sets
  `rolloverRequested` (persisted; survives reloads); `--cancel` clears it;
  duplicate schedules are no-ops.
- **Manual, immediate**: `/ralph rollover --now` (active loop + idle) performs
  the switch right away.
- **Opt-in heaviness trigger** (`/ralph config` → "Auto session rollover",
  **off by default**): the session's health is measured by
  `measureSessionHealth` — the session file size and the branch message
  count. (A render-time limit was deliberately dropped: the timed
  `getBranch()` walk measures the JS runtime's enumeration cost, not the TUI
  render cost, so a fixed millisecond limit is not portable across
  hardware.) At each cycle boundary, `probeSessionHealth` rolls the loop
  over when any limit is met or exceeded (`maxMB`, `maxMessages`; defaults
  50MB / 3000). The manual command works regardless of the setting.
- The automatic/scheduled triggers dispatch the switch as
  `pi.sendUserMessage('/ralph rollover --now', { expandPromptTemplates: true })`
  — session control (`ctx.newSession`) is command-context-only, and pi
  executes extension commands immediately (or defers them until the in-flight
  settle finishes). The `rolloverRequested` flag is NOT cleared on dispatch:
  a failed dispatch retries at the next boundary; the command clears it on
  success (carried state) and the terminal old-session entry clears it there.
- Done/budget checks still win: an exhausted backlog, a completed goal, or a
  reached `maxIterations` stops the loop instead of rolling over.

## 4. Mechanism

`rolloverNow(ctx: ExtensionCommandContext)` (shared by `--now` and the
boundary dispatch):

1. `prepareNextIteration(ctx)` — the next-iteration state computation extracted
   from `startFreshIteration` (backlog done/goal done/max-iterations stops
   included), so both paths increment `iteration` identically.
2. Persist the terminal state in the old session; capture the completion
   summary (carried `loopStart` vs on-disk backlog).
3. `ctx.newSession({ parentSession, setup, withSession })`:
   - `setup(sm)`: copy the old `.db` to `<new session id>.db`, `addSource` +
     save (the new session simply has its backlog file), then append explicit
     `/ralph dnd` and `/ralph auto` overrides and the carried `STATE_TYPE`
     entry via `sm.appendCustomEntry` — on the NEW
     session's SessionManager — and record the old session's model selection
     (`sm.appendModelChange` / `sm.appendThinkingLevelChange`) so a later
     resume of the new session restores it natively. This must happen here,
     not in `withSession`: the
     moment the session is replaced the old extension instance's `pi` facade
     goes stale (the runtime tears the old runtime down — any `pi.appendEntry` /
     `pi.sendUserMessage` from the old instance throws "stale after session
     replacement"), so nothing may be sent through the old `pi`. The runtime
     host re-issues the new instance's `session_start` after `setup` (all
     modes: TUI, RPC, print), so its branch scan finds the carried entry and
     restores the loop state (tool activation and status included). An
     entry appended in `setup` is visible whichever way the first
     `session_start` ordered itself.
   - `withSession(rctx)`: only the fresh replacement context is used —
     `rctx.sendUserMessage` delivers the fresh iteration prompt, `rctx.sendMessage` the completion summary (when
     non-empty), `rctx.ui.notify` the copy-failure error. The old instance's
     in-memory state is set to the carried state (memory only) so the one-shot
     status render shows the active loop on the new session's surface. No
     `CONTEXT_BOUNDARY` marker (a fresh session has no prior iteration context
     to cut).
4. Cancelled switch → restore the previous state (queued cycle intact).

## 5. Surface changes

- `RalphState`: `+ rolloverRequested?: boolean`, `+ continuedFrom?:
  { sessionId, sessionPath, iteration }` (validated; ride `normalizeState`
  's rest-spread).
- Model/reasoning-level preservation: a fresh session resolves its model and
  thinking level from the configured defaults (an empty session has nothing
  to restore from), and other extensions' `session_start` handlers may move
  the live model further (and append their own `model_change` entries to the
  branch — live regression: a model-syncing extension re-applied its default
  before the rollover restore ran). So the selection is captured by
  `rolloverNow` (`ctx.model` / `ctx.thinkingLevel`) and carried in the loop
  state as `carriedSelection: { provider, modelId, thinkingLevel? }` (never
  re-derived from the branch). `session_start` applies it to the live
  runtime (`restoreContinuedSelection`): only on reason `"new"` (the host
  re-issues session_start after the rollover's setup; a later resume restores
  the selection from the branch itself and must not clobber a user model
  change made since) and only when the restored state has `continuedFrom` —
  the carried `provider`/`modelId` are compared with the live selection, and
  `pi.setModel` (resolved via `ctx.modelRegistry.find`) /
  `pi.setThinkingLevel` apply the difference. Unavailable models and missing
  auth are reported as warnings, not fatal.
- `RalphConfig`: `+ rollover: { enabled, maxMB, maxMessages }`
  (opt-in, `enabled` defaults false; `migrateRollover` fills older stored
  configs); config GUI gains three rows.
- `/ralph` completions + `knownCommands`: `+ rollover`.
- `prompts/iteration.md`: no continuation clause — the session-rollover
  lineage stays out of the iteration prompt (context budget); the status bar
  marker and `/ralph status` carry it.
- Status bar mode word: `on (rollover: next cycle)` while scheduled.
- Continuation marker: the rolled-into session's status bar shows
  `· ↩ <source-session-id[0:8]>` (both the active and the idle lines; it stays
  after a stop — the session is still the continuation). It follows the
  non-default modifiers, so the active line reads e.g. `on (compaction) ·
  ↩ 01a18824 · cycle: task …` — the modifiers group with the state word, the
  lineage marker comes after. `/ralph status` appends `· continued from
  session <id> (iteration <N> carried over)`.
- Rollover-limit progress: every loop-active `/ralph status` notification
  (running, paused, blocked, cycle-boundary, and stop-pending states) appends
  `· session: file <x.x>MB/<maxMB>MB · messages <n>/<maxMessages>
  (auto rollover disabled)` — the `(auto rollover disabled)`
  note appears only when the automatic trigger is off, making explicit that a
  manual `/ralph rollover` always works. File size and message count are the
  current measurements (`measureSessionHealth`). Stopped loops show no
  segment (there is no loop to roll over).

### Boundary

- No change to same-session cycle behaviour when rollover is off/unset (the
  default): the opt-in probe is the only new code path on the hot path, and it
  runs at most once per cycle boundary.
- `/ralph new` (backlog-only clone for idle/manual use) is unchanged except
  its description now points active loops at `/ralph rollover`.
