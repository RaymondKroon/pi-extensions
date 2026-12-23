# Ralph loop: behavioral contract

Ralph runs a persistent plan in Pi. The backlog records what remains; a fresh
iteration resumes from that record, not from the previous conversation.
See the [backlog and command reference](docs/ralph-backlog.md) for usage,
[cycling and verification](docs/cycling-and-verification-design.md) for policy
rationale and the [worker guide](docs/subagent-design.md) for delegation.

## Backlog and scope

Each Pi session owns a SQLite backlog at `<agent dir>/ralph/<session-id>.db`.
Opening a legacy Ralph file migrates it. Serialize mutations per backlog.
The model uses `ralph_todo` and `ralph_goal`, never direct file access.
Loop state belongs to the session branch, not the project or the task text.

| Mode | Work selection | Normal end |
| --- | --- | --- |
| Task | Open tasks in the selected scope | No open work in scope |
| Goal | Plan, execute and re-evaluate against the saved goal | User approves completion |
| Auto | All lists, one numbering sequence; add to the session list by default | An empty backlog alone does not stop the loop |

Idle reads cover the session backlog. Numbered actions respect the active
scope. `next` resumes the active task before selecting new work and skips
`Findings: ` references. Default lists show open tasks and counts. Hiding
completed tasks must not renumber them or prevent reopening them.

With auto mode on, reaching the context threshold or explicitly adding,
updating or completing tasks can arm the loop. Stop suspends threshold-based
arming, not a new explicit request. Changing the setting alone does not switch
loops. A pending draft suppresses automatic work.

## User control

- Pause prevents the next turn. Resume continues the pending phase, including
  recording, without bypassing a decision or approval. A question during work
  is not an iteration boundary. Never replay a user message as a new request.
- A work decision blocks until resolved. Do Not Disturb refuses new requests
  without pausing, replacing an existing decision or expanding permissions.
  Seek and verify an authorized alternative. Goal approval is always separate.
- Session overrides survive reload without changing defaults. Directory and
  branch settings take precedence over global defaults. Honor saved policies
  when migrating older settings.
- Home exposes the goal, lists, counts and history. Support keyboard navigation,
  host keybindings, readable themed rows and visible review actions. Keep task
  views usable without a goal.

## Goal lifecycle

**Draft and confirm.** A draft belongs to the current session branch, not the
backlog. Drafting or declining review keeps the text for chat and pauses auto
work, including budget handoffs. Restore text and pause, never consent. Only
explicit confirmation saves a proposal and starts or switches to a goal loop.
Enter alone is not consent. Preview retained tasks; allow edits and a loop-only
commit policy. Discard unconfirmed policy changes. Do not apply a stale review
after cancellation, reload or intervening state changes.

A confirmed follow-up atomically archives the approved goal, receipt, evidence,
completed tasks and logs, then opens the new goal. Retain open tasks with their
checkpoints and logs. Read-only history is excluded from active counts and
numbering. A first proposal keeps the existing plan. The model cannot rewrite
the saved objective or acceptance criteria.

**Plan and execute.** With no tasks, plan. Begin the first task in the same
context under either cycle policy. With a nonempty, fully completed plan,
finish recording and stop for fresh re-evaluation. Distinguish review pending,
review in progress and waiting for approval. If review finds gaps, record work
and return to execution in a fresh context.

**Verify and claim.** Only an iteration that *started* in re-evaluation may
claim an `open` goal. Require no open tasks and evidence covering the criteria.
Known failures require more work. A successful claim changes the goal to
`claimed`, ends the turn and waits for the user.

- Manual and visual evidence needs no Git repository or script. Distinguish
  direct observations from judgment left to the user. Check local artifacts
  for changes; missing or changed required evidence blocks approval.
- Only the user configures scripted checks, scoped to the canonical Git root.
  Run them sequentially there without a shell. Require success and store the
  receipt separately from model evidence. At approval, verify check definitions,
  revision, index, working files and non-ignored untracked content against the
  receipt without rerunning commands. Do not accept stale or unverifiable
  receipts. Legacy claims retain their original human review flow.
- Only the user's `/ralph approve` makes a claim `done`. Rejection or withdrawal
  reopens the goal with the reason as its checkpoint. Resume is not approval.

## Iterations and recovery

Cycle policy is per mode. `budget` (new default) keeps related tasks together
until the configured context threshold. `task` isolates completed tasks and
cycles on later goal-plan growth. Initial planning and budget-mode completion
can earn one continuation when work and budget remain. An empty follow-up
pauses. Do not turn errors, truncation or bookkeeping alone into repeated
work iterations.

`maxIterations` counts parent contexts, including planning, review, recovery
and requested cycles, not recording turns or workers. Exhaustion stops the
loop. A separate stall limit pauses after consecutive handoffs without new
evidence. Count completions, plan changes, bounded checkout changes and new
experiment results, not reworded notes. Resume clears the streak, not the cap.

At a cycle boundary:

1. Record finished work and checkpoint unfinished work on the task, or on the
   goal for taskless planning or review. Preserve the task definition. Include
   failures, useful findings and the next step. Add tasks only for new work.
   Bound work calls during recording; remind, then interrupt continued work
   and recover recording. Never override a user abort.
2. Persist the pending phase so reload can resume without repeating finished
   recording. `ralph_cycle` requires a reason, rejects a pending cycle or stop,
   and can arm idle auto mode. Carry the reason forward. A requested reload
   takes effect before the next iteration's first model request.
3. Keep the current iteration visible. Optional Pi compaction (on by default)
   hides finished work without a model call or deleting the audit trail.
   Show loop-local completions and changed checkpoints **before** the model
   boundary. Limit injected notes, never the stored evidence. Even if compaction
   is off or gated, exclude finished iterations and summaries from fresh model
   context while preserving the active tool and instruction set. Escape must
   not launch another turn.

## Moving between sessions

- **Import** merges data only. Ralph sources default to open tasks; `--all`
  includes completions and linked logs, `--goal` selects only the goal. Preserve
  categories unless overridden. Guard duplicate imports and goal replacement
  unless forced. Markdown import does not accept Ralph-only selectors.
- **New** copies the goal and open tasks (all tasks with `--all`) into a fresh
  session. Leave the source untouched. Never clone or start a loop this way.
- **Rollover** continues an active loop. Schedule or cancel a boundary switch,
  request it immediately while idle, or opt into size/message thresholds.
  Completion and iteration limits win. Carry the full backlog, source lineage,
  scope, pending state, settings, iteration budget, model and thinking level.
  Refresh comparison snapshots. Keep the old session as an inactive archive;
  resuming it must not duplicate the loop. Restore the original state on
  cancellation. A failed dispatch must not silently lose a scheduled request.

## Delegation and trust

Workers are opt-in. Without a grant, omit delegation from tools and prompts.
Implementation and parallelism need separate grants. Respect phase, scope,
launch limits, concurrency and deadlines. Pauses and pending decisions or
approval forbid implementation. Scope changes invalidate outstanding work.

During active work, route eligible batches of four or more direct reads to one
background investigation or goal review. Preserve direct reads when admission
is unavailable and allow direct verification after the automatic launch.
Independent calls may run concurrently even in the foreground. Foreground
waits for results before the parent's next turn. Background returns a job ID
and wakes the same parent once per report or checkpoint. Keep decisions per
batch. Cancellation invalidates pending wakes; a clean wait is not a stall.

Each worker has its own Pi session and role-specific tools, never Ralph controls.
All roles default to worker-local codemode when active in Pi. Investigation
and review otherwise get only `read` by default. Preserve local history only for
persistent sessions. Restoring it runs nothing and grants nothing. Steering is
worker-specific and cannot extend permissions or deadlines. Follow-ups are new,
charged, tool-free calls. Return bounded reports, not transcripts or reasoning.

Workers share the live checkout. Declarations coordinate dependencies and
conflicts; they are not a sandbox. Edits take effect immediately without rollback.
The parent verifies actual changes and owns selection, completion, decisions,
commits, cycling and claims. Worker activity alone is not progress. Use Pi's
model registry, not independent clients. Keep secrets out of worker inputs,
checkpoints, logs and evidence. Never upload local verification artifacts.

## Completion and release

Complete one coherent change with focused tests and a log of paths, commands
and results. Commit policy is independent of cycling: group verified milestones
before handoff or stop, commit per task, or leave staging and commits to the
user under `manual`. Never push or include unrelated or unfinished changes.

For this extension, run `bun test` and `bun run typecheck`. Preserve task and
goal end-to-end coverage and use local mocks for worker tests. Release requires
all planned tasks complete and user review of Home and approval in a real session.
