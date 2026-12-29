---
name: ralph-backlog
description: Full reference for ralph_todo, ralph_goal, ralph_cycle and the optional ralph_delegate tool. Read before using an action you are unsure about.
---

# Ralph backlog reference

The `ralph_goal` tool is available before a loop starts. If `ralph_todo`
is unavailable, start a loop with `/ralph start` to activate the other tools.

The ralph-format backlog is a SQLite database (marker table
`ralph_schema(name='ralph', version=4)`); the extension marks the format —
`.db` is the database, the legacy `.ralph` name is the line-oriented text
format, auto-migrated to a `.db` file when opened. `ralph_todo` is its only
interface: never read or modify the file by any other means (no file tools, no
grep/cat/sed). Target: the session's ralph file (`<session-id>.db` in pi's
global agent directory) — the active loop's backlog when a loop is running.
Tasks are addressed by their position number as shown by
`list`/`next` (e.g. "1", "2", …). Task-numbered actions are scoped to the
active loop's category — except the auto loop, which works through **every
list** (one global numbering, each task shows its list).

## Actions

### next
Compact view of the selected open task, or the first open task when none is selected. With `task`, explicitly select that open
task and make it active instead of resuming the current task. Prefer it over `list` when you only need the next task. Reference entries (titles starting
with `Findings: `) are not work items and are skipped; when only reference
entries remain open, the result says so and lists them. (The larger objective
is not a `Goal: ` task — `next` never skips a `Goal: ` title.) The Findings
layer is deprecated — prompts no longer create these entries (durable findings
go to the project documentation) — but the skip stays for backlogs that still
contain them.

### list
Compact by default: counts, per-list counts, and open tasks only. In chat,
a collapsed list result shows the counts and current or next task. Expand
the tool result to see the full response. This doesn't change which tasks
the model receives.
- `category` — filter to one list (must exist).
- `task` — show a single task's detail (completion time, body, checkpoint,
  completion log) instead of the whole backlog.
- `verbose: true` — also include completed tasks (the 10 most recent by
  completion time, plus a counter with the number ranges of the older ones)
  and checkpoints. Completion log entries are never listed (they grow
  unbounded in long sessions); read them with `task` (single-task detail) or
  `search`.

### search
Case-insensitive substring match over task titles, bodies, checkpoints, and
completion log notes. Requires `query`; `category` optionally scopes the
match. Use it instead of grepping the backlog file.

### complete
Marks the task (number via `task`) done. In a new active loop include a
nonempty `note` with the outcome and verification, or why verification is
not applicable. The note becomes the self-reported completion log entry.
Manual editing outside loops still permits no note. Follow the configured
commit policy and the tool result. With task cycling stop after each task;
with budget cycling continue if work remains and no handoff is pending.

With `kind: "reopen"` it re-opens a completed task instead (the task must be
done; an already-open task is an error). This clears the completion
timestamp and returns the task to the open list — it never triggers a cycle
boundary. With `note` it records the log entry with the reopen marker
(cross).

### checkpoint
Loop only. Replace the active task's checkpoint with a self-contained
`note`: relevant user constraints, changed paths, verification status,
failed approaches and exact next step. Do not rewrite acceptance criteria.
A checkpoint alone does not force a new context. At handoff, re-record
the note if prompted, even if it is unchanged. Ralph retries once before
pausing rather than discarding a selected task's context without a current
checkpoint. Completion clears the checkpoint. `next` and `list task <n>`
show the full note; injected copies respect `checkpointCapChars` (600
characters by default; 0 disables the guideline).

Both task and goal checkpoints can include an optional `finding` object,
e.g. `{"experiment":"bun test parser","result":"Only empty input fails"}`.
Keep the relevant details in the note too. Ralph compares normalized
experiment/result pairs for stall detection; these are not verified checks.

### add
Adds one task (`title`, optional `body` as markdown bullets) to a list given by
`category`. Missing lists are created, and an omitted `category` defaults to
the loop's session category (auto-created at loop start). `add` starts the
auto loop first when auto mode is "on" and no loop is active yet; each entry
should be self-contained for a fresh session: what remains, why, relevant
paths, and the exact next step.

### add-many
Adds several tasks at once via the `tasks` array (`title`, optional `body`,
optional per-task `category` that overrides the batch `category`) to the list
given by `category` (required). Use this for a complete plan or a batch of
distinct work items rather than collapsing them into one task. All-or-nothing:
if any entry is invalid, nothing is added.

### new-list
Creates a new list with `name`. Creating a list is explicit and separate from
adding a task.

### update
Changes an existing task's `title` and/or `body` (`task` number required;
`body` replaces the whole body, an empty string clears it). With `category`
it moves the task to that list (the session backlog auto-creates a missing
list, other backlogs need an existing one). Use it when a recorded task is
stale or wrong instead of adding a duplicate — including planned tasks in a
task/goal loop. On the session backlog it starts the auto loop first when
auto mode is "on" and no loop is active yet.

### log
Records a completion entry for a task (requires `task`). `date` is
`YYYY-MM-DD` (defaults to today). `kind: "reopen"` (default `"done"`) marks
the entry with a cross instead of a check when re-opening a completed task.

### move
Reorders a task within the list: `direction` "up" or "down", optional `by`
(number of positions, default 1). To move a task to another list, use
`update` with `category`.

### delete
Deletes a task (`task` number required). Works on open and completed tasks.
The number is resolved in the loop's scope; `category` optionally resolves it
in a different list (same override as `list`/`search`). Completion log
entries that referred to the task are deleted with it: an entry always
belongs to a task.

### import
Converts a Markdown TODO file (`file`, relative to the project) into the
ralph format, always merging into the session's ralph file (even with an
active loop). Each source file is only imported once. Imported tasks are
stamped with `category`, which defaults to a name derived from the file name
(`TODO_EMAIL.md` → `Email`). `force: true` overwrites an existing non-ralph
session file (default false).

### init
Bootstraps an empty backlog at the target path when it does not exist yet.
Idempotent; refuses to overwrite a non-ralph file.

## ralph_goal actions

`ralph_goal` manages the single goal of the same backlog (the session's
ralph file — the active loop's backlog when a loop is running). The goal is
the user's contract: the model cannot edit an existing goal.

### draft
When the user wants to develop a goal together, use `draft` with the full
objective and acceptance criteria in `body`. This updates a short preview
above the chat input without opening a dialog, writing the backlog or
starting a loop. While idle or in an auto loop, take feedback in chat and
revise the draft as often as needed. Use `show` to recover the full text.
Keep the objective short. Separate sections with blank lines and give
each acceptance criterion its own bullet.

### propose
When the user requests a new goal, open review as soon as the goal is clear.
If you needed clarifications, incorporate the answers and call `propose`
alone without asking for another yes. Opening review is not consent to
start. Stay in chat if the user wants only a draft or has dismissed review.
Omit `body` to review the current draft, or
supply the full objective and acceptance criteria:

```json
{"action":"propose","body":"Support mobile checkout.\n\n## Acceptance criteria\n\n- At 390px the total and Pay button are visible together."}
```

In the terminal, a full-screen review hides the chat and keeps the actions visible.
Use **↑/↓**, **PgUp/PgDn** or **Home/End** to scroll. Fullscreen terminals
also support the mouse wheel and clickable actions.

- **C** or a click on **Commit policy** cycles `milestone` → `task` →
  `manual` → `milestone`, starting from the configured policy. The selection
  stays visible while scrolling and survives edits. Only **Y** applies it,
  for this goal loop only. Returning to chat discards the selection, not
  the draft. To change the default, use `/ralph config`.
- **Y** saves the reviewed text and starts the goal loop when the turn ends.
  Only the user can approve completion later. A proposal cannot replace an
  open goal or one awaiting approval. For a noninteractive start use `--ralph-goal`.
- **E** edits the original Markdown. Submitting edits returns to review;
  it does not start the goal. Esc in the editor keeps the previous draft.
- **N or Esc** returns the draft to chat for refinement. Don't reopen
  review until the user asks. RPC clients use their editor and confirmation
  dialogs instead and use the configured commit policy.
- **`/ralph draft`** lets the user reopen the full draft and confirm a
  start directly. **`/ralph draft discard`** clears the preview and draft.
  Drafts are stored on the current Pi session branch and survive reload
  and resume. Discarding a draft does not erase conversation history.
  For older sessions, `/ralph draft` can recover the last draft from a
  successful Ralph tool reply. Recovery never starts a loop by itself.

**After approval:** Draft the next goal in the same Pi session. Drafting,
editing or cancelling leaves the approved goal and task list untouched.
Confirming the follow-up archives the approved goal, evidence, verification
receipt, completed tasks and their logs together. The new goal starts at
**0/0** with a fresh plan unless there is open work added since approval.
Review shows those open tasks; they carry over with their notes and checkpoints.
Archived tasks don't count toward the new plan or its task numbers.

In `/ralph` Home, press **H** for read-only **Goal history**. Use **←/→**
for newer/older goals, **j/k** or **PgUp/PgDn** to scroll, and **Esc** to
return. Inside a task list, **H** still toggles completed tasks in that list.

**Switching from auto:** No manual stop is needed. The confirmation shows
task counts and previews open tasks by list. Except for the archive on a
follow-up, all lists stay in the backlog. Every open task becomes part of
the plan. Completions already in the backlog before the first goal are still
visible, but do not count toward its plan unless reopened. If no tasks are
open, the first goal starts in planning. The Auto mode setting stays unchanged.

Saving a draft or returning to chat from review **pauses auto work**.
Messages refine the draft without resuming the backlog, even after reload.
Use `/ralph draft` to review and confirm the goal, or `/ralph resume`
to continue auto work instead. Discarding the draft leaves an active loop
paused; the next message resumes it as usual. The user can also run
`/ralph draft` directly from an ordinary auto pause (including after
Escape or reload). No need to resume the old work first. Returning to
chat from review keeps auto paused for refinement.

An abort, loop transition or backlog change invalidates confirmation.
Pending decisions, stops, handoffs, task loops and goal loops still prevent
a switch. If a paused auto loop has a queued handoff, finish it or run
`/ralph stop` while idle, then `/ralph draft`. Stopping keeps the draft.

### show
Shows the current draft, including a follow-up to an approved goal. Otherwise
prints the saved goal's status, body, evidence, and checkpoint. No active loop needed.

### checkpoint
Goal loop only. Replaces the single goal checkpoint — the durable state of
task-less planning/re-evaluation iterations. Requires `note`. The note is
re-injected into every goal-loop prompt, so keep it to a few lines (changed
paths, one-line verification status, failed approaches, single next step):
over the `checkpointCapChars` guideline (default 600, 0 disables) the result
asks you to re-record a condensed one, and the injected copy is truncated
with a pointer to the full note (`show`).

### complete
Goal loop only. The iteration must have **started in re-evaluation**, even
without configured checks. An empty plan means planning, not review. After
completing the last task, finish recording and stop. Ralph automatically
starts a fresh review iteration. Verify every acceptance criterion there.
The status bar shows **goal review pending** after the last task, then
**reviewing goal** while the agent checks the criteria in the fresh iteration.
**Waiting** with `goal: claimed` means it's your turn to review the evidence.

The goal must still be `open` with no open tasks. Supply verification evidence
in `note`. A claim pauses the loop for the user's approval.
Only the user can move `claimed` → `done` with
`/ralph approve`; there is no model tool action for approval. To reject a
claim, reply with what still needs work or use `/ralph reject <reason>`.

No scripts or Git repository are needed for visual or manual review. Include
`observations` with the claim when appropriate, for example:

```json
{
  "action": "complete",
  "note": "Desktop checkout verified; phone review requested.",
  "observations": [{
    "criterion": "Total and Pay button visible together",
    "method": "visual",
    "status": "needs-human",
    "steps": "Open checkout on a phone and focus the address field.",
    "expected": "Both controls are visible above the keyboard.",
    "actual": "Desktop emulation could not reproduce a phone keyboard."
  }]
}
```

`method` is `visual` or `manual`. Use `model-observed` only for something you
actually inspected, `needs-human` for judgment or unavailable equipment.
Known failures require more work, not a claim. Optionally reference a local
`artifact` (relative to the Git root or working directory outside Git); set
`required: true` when the user requires it. Use sanitized evidence. Ralph
hashes files locally, never uploads them, and checks for changes on review.
Approval accepts the manual checks too. A missing or changed required artifact
blocks approval. Reject a stale claim and reverify.

**Optional scripts:** in an interactive session use `/ralph config checks`
to edit and confirm a JSON array, e.g.
`[{"id":"tests","argv":["bun","test"],"timeoutSec":180}]`. Use `[]` to
disable. Settings are stored under the agent directory, scoped to the canonical
Git root, not inherited from the project, model, or global defaults. Only
trust commands and repositories you are willing to execute: tests can run
modified project code with your permissions. Avoid secrets in commands/output.
Checks run sequentially at the root during goal re-evaluation, without a shell.
All must exit successfully; their results are saved separately from the model's
note. Approval checks the definitions, revision, index, working files and
non-ignored untracked content again without rerunning commands. Keep Ralph's
DB and generated output outside this source set. Ignored files and external
services are not verified; submodules and other unsupported files can prevent
fingerprinting. Legacy claims retain their original human review workflow.

### withdraw
Goal loop only. `claimed` → `open`. `note` describes what is missing and
becomes the goal checkpoint.

## Ralph commands

Open Ralph Home with bare `/ralph` and press `?` for the full, read-only
command list. Press `Esc` to return to Home.

Open a list to see open tasks. Press **H** to show completed tasks, newest
first, or hide them again. **o** shows a task's details and log; **Space**
completes or reopens it with a reason. Hiding history doesn't renumber tasks.
**J/K** move between open positions, skipping completed tasks.

- `/ralph dnd [on | off]` toggles Do Not Disturb with no argument, or sets it
  explicitly for this session. It survives reload and Ralph rollover but
  doesn't change the defaults in `/ralph config` or clear a pending decision.
- `/ralph auto [on | off]` toggles Auto mode with no argument, or sets it
  explicitly for this session. It survives reload and Ralph rollover without
  changing the settings in `/ralph config`. It doesn't start, stop, or switch a loop
  by itself; use `/ralph start` or `/ralph stop` for that.
- `/ralph pause` lets the current turn finish without starting another.
  `/ralph resume [note]` continues the loop or its pending recording turn.
  Resume does not bypass a decision or goal review.
- `/ralph review` displays a pending decision or a claimed goal with evidence.
- `/ralph reject <reason>` reopens a claimed goal, saves the reason as its
  checkpoint, and continues the goal loop. Use `/ralph approve` to accept it.
- `/ralph next` previews the next open task and checkpoint without starting
  the loop.

## Do Not Disturb

Enable **Do Not Disturb** in `/ralph config` to have Ralph make work decisions
without asking you or pausing the loop. Ralph checks project evidence,
chooses and verifies a reasonable approach, and keeps working on the current
task. If the first approach is unavailable, it looks for alternatives before
reporting a blocker. This does not grant new permissions. Existing pending
decisions and goal approval are unchanged. To allow new decision requests
again for this session, run `/ralph dnd off`.
Legacy `autoApproveDecisions` settings migrate to `dndMode` without retaining
any auto-approval behavior.

## Auto mode

The **auto loop** (the "Auto mode" setting in `/ralph config`: off / on) runs
through the per-session ralph file with `ralph_todo`. It stores its state in a per-session file in the `ralph`
directory of pi's global agent directory (`<session-id>.db`, like sessions
in its `sessions` directory) and uses one session category per session, named
after the pi session when it has a name (e.g. `Fix login flow` — spaces are
kept; the ralph format quotes spaced list names) or `General` for unnamed sessions (a restarted loop continues the same
category). The loop works through **every list** in the file — `next`,
`list`, and `complete` are unscoped (one global task numbering, each task
shows its list) — while `add` records to the session's own list by default, so
lists you add by hand are picked up automatically. It cycles on its context
budget by default (see Cycle policy), tells the model to finish up and
record todos for the next iteration, and pre-activates the remaining Ralph
tools so arming the loop does not change the prompt prefix.

- `off`: nothing automatic; a plain `/ralph start` runs the regular task loop.
- `on`: the auto loop arms itself when the context crosses the budget — at
  session start (e.g. a resumed long session) or mid-session — asks the model
  to record the remaining work as todos, then iterates from the backlog.
  A plain `/ralph start` also starts the auto loop. Stopping the loop
  suspends the automatic intercept. Use `/ralph auto on` to re-enable that
  intercept; an explicit `ralph_todo` `add`/`complete` on the session backlog
  can also re-arm the loop. While an idle session has a goal draft,
  neither context usage nor tools arm auto. Review or discard the draft
  first, or explicitly start work with `/ralph start`.

The handoff is deliberately tolerant of a bad state: when an iteration reaches
its context budget, the model may leave the code broken or half-done — the
finish-up turn records the remaining work (including what is broken) by
checkpointing the in-progress task without changing its body, and
adds todos only for genuinely new work items. The same commit policy applies
to auto, task and goal loops.
Record relevant findings in the checkpoint. A handoff does not require
editing project documentation, creating a skill, or installing a tool.

Without an active auto loop, `ralph_todo` reads the session backlog unscoped.
`add`, `add-many`, `update`, and `complete` on the
session backlog start the auto loop first when auto mode is "on" and no loop
is active yet — including right after an explicit `/ralph stop`, because the
recorded todo is a new request that supersedes the stop (the stop only
suspends the automatic context-budget intercept).

## Configuration

`/ralph config` opens on **Loop**. Use **Tab** and **Shift+Tab** to move between sections, **↑/↓** to select a setting, **Enter** to change it, and **Esc** to go back or close. All tabs share **Save to**: **Session**, **Directory** (and current Git branch), or **Global**.

Each setting resolves from Session → Directory → Global → Default. The row shows what is saved in the selected scope, including **Unset** when there is no override. **In use** shows the value Ralph is actually using and its source. It appears next to the saved value on wide terminals, below the highlighted setting on narrow terminals, and in editors. To remove an override, cycle a choice to **Unset**, select **Unset** in a model picker, or clear a numeric field and press Enter. Unset differs from saving an explicit `off` or model `inherit`. It reveals the next applicable value. Session overrides entered here reset on reload or session change. Directory and Global edits apply in the current session where not shadowed, and are loaded when other sessions start or reload. They do not update other already-running sessions.

## Delegation (`ralph_delegate`, opt-in)

**Setup:** In `/ralph config`, Tab to **Workers**. **Delegate work** permits extra calls to the selected models and sends them the assignment, goal/task constraints and requested file content. **Parallel workers** and **Enable implementation** are separate opt-ins. All three default off. Use **Session** for a temporary opt-in, or **Directory** or **Global** to save the permissions and limits for future sessions. Global permission applies even in new projects without a Directory override, so choose the scope and models you trust. Durable permissions come only from the current override store in the Pi agent directory, not project config, older `workers-*.json` files or saved session records. Ordinary context cuts and `/ralph pause` do not reset the settings.

**Tools per role:** On **Workers**, open **Investigate tools**, **Review tools** or **Implement tools**. Space toggles one tool or all tools under an extension or MCP server. A partial group shows `[-]` and a count; Space selects the rest. Enter saves the selected names (even an empty list), Esc cancels. New tools added later are not automatically granted. Choose **Unset** to inherit. All roles start with `read` and, when active in Pi, `codemode`. Implement also gets `edit` and `write`. Explicit tool lists replace these defaults. The old patch and bash settings don't enable direct implementation or shell access. Choose the new settings explicitly.

The picker lists Pi's callable tools, including active extension tools and registered codemode/deferred MCP tools. Ralph controls, hidden tools and other model-only tools aren't available. Active Pi codemode is special: selecting it gives the worker its own store and catalog of selected tools, not the parent's. A saved but inactive tool is omitted until available again. Check the actual loadout in the delegation result.

**Trust and side effects:** A role is not a sandbox. Selected tools run with Pi's usual permissions and can affect real files and services. Even investigation and review can make changes if you give them such tools. The selected model can see tool results, including errors. Avoid granting access to material that model should not receive.

**No loop required.** In ordinary Pi chat, try “Have a worker review `src/parser.ts` for missing error cases.” With implementation enabled you can also request changes. No backlog or clean Git checkout is required. Standalone workers receive the assignment, not backlog or approval text. Omit `task` and `dependsOn`. For parallel implementation, declare `resources` and `independent` on each proposal.

**During a wait:** While a goal awaits approval or a decision is pending, investigation, review and transcript follow-ups are available, not implementation. Worker decisions don't resolve the parent decision or approve a goal. A manual pause also permits these roles, but typing a regular message still resumes the loop. Starting, stopping, pausing or resuming a loop expires outstanding handles. Wait for recording and context handoffs to finish.

| Worker control | Default | Effect |
| --- | --- | --- |
| Maximum workers | 3 | 1–32 simultaneous workers per Pi session, excluding the parent. Parallel off always means 1. |
| Delegations per task | Unlimited | Enter 1–100 to cap starts per task per loop, or 0 for unlimited. Clear the field to inherit. Saved caps still apply. All roles share the count, including failures and starts made while unlimited. Editing, moving or reopening a task keeps its count. A replacement task gets a fresh count. Planning and re-evaluation each have their own allowance. Standalone chat and waiting share a separate allowance per Pi session, restored on reload. |
| Worker timeout (seconds) | 300 | 1–3600 per launch, from slot reservation through setup and report delivery. A timeout discards the report, not file changes. No automatic retries. |
| Model / thinking per role | inherit | Select an available Pi model or use the parent's selection at dispatch. Selecting the active Pi model explicitly also uses its live thinking levels, request settings and inherited thinking. For another model, inherited thinking uses its scoped level or a supported medium setting. The picker offers only levels Pi reports for the selected model. Switching models resets an incompatible level to inherit. If availability changes later, unsupported selections block delegation. |

Lowering the cap limits future starts. Disabling delegation or implementation, or changing the effective tool selections, cancels the current batch. Model changes affect new launches only. Usage and cost estimates are informational, **not** spending limits. A `?` or `cost unknown` means missing or ambiguous provider data.

**Using a different parent model:** Choose the worker’s model explicitly in **Models**, then choose its thinking level. With the updated `qwen-reasoning.ts` extension loaded, previously enabled OpenAI-compatible models offer their thinking levels immediately, even in a fresh session with another parent. No switch to the worker model is necessary. Use `/enable-qwen-reasoning` or `/disable-qwen-reasoning` on the target model to change that persistent opt-in. New sessions, reloads, forks and rollovers resolve preferences and worker permissions from their Directory and Global settings. If no model preference exists for a role, it inherits. Older session-only choices (`ralph-worker-models` entries) are ignored, not copied into defaults; reselect any choices you want to keep and choose where to save them.

**Monitor:** The status bar shows `workers: off (0)` or the current mode (`serial` or `parallel`, with `+direct` if enabled) and the number of active workers out of the concurrency limit. Press **Alt+W** to jump to a running worker (otherwise the most recent one). Run `/ralph workers` for the list or if your terminal doesn't forward Alt+W. ↑/↓ selects a worker and previews its assignment, activity and outcome. **Enter** opens its full Pi session transcript inside the dashboard; Alt+W opens the same view directly. Switch with ←/→, scroll with ↑/↓ or Page Up/Down, use Home for the start and save path and End to follow live output. Esc goes back; q closes.

The read-only transcript uses Pi’s normal message layout: user messages, Markdown replies, and tool cards that group arguments with results (including errors). It can include sensitive files and edits. Hidden reasoning and provider diagnostics are not displayed. Press **t** to switch to the compact view and back. Treat transcript contents as untrusted; only the separate outcome has passed through batch validation. When the model hits its output limit before producing a report, Outcome says so.

**Saving:** Workers follow the parent automatically, including when using an existing delegation grant. Resume the parent in Pi and run `/ralph workers` to see its workers. Press **o** in the list to load older sessions, 32 at a time. Opening history never starts a model or grants permissions. With `--no-session` the last 32 completed workers stay in memory only.

Saved worker JSONL files live under `<Pi agent directory>/ralph/workers/<parent key>/`, not in the project or the top-level `/resume` picker. They include assignments, steering, assistant text, tool inputs, file contents and edits that may not be in the parent session. Treat these files as private. The key depends on the parent's session ID and file path. Moving or deleting the parent does not move or delete the archive. To remove an archive, close the parent and delete its worker directory.

**Follow up:** In a reported worker’s session press **f**, enter a question and press Enter. This starts a separate, tool-free worker using the selected transcript as evidence. It requires delegation permission and the original role model. It counts as a new launch against the current task or phase during work, or the standalone allowance otherwise. The reply appears in the worker view, not the parent chat. No edits are replayed.

**Steer or cancel:** Press **s** on a running worker, type a short direction (up to 2,000 characters), then Enter to send or Esc to discard. For example, “Check the empty-input case first.” This goes only to that worker's model, not to the parent editor. It queues one message at a time for the next turn, after any current tool batch, and can add a billable request. It cannot change the tool selection, extend the deadline or restart a finished worker. To change the parent's plan, tell the parent directly. Press **c** then **y** to cancel just the selected worker. Cancellation does not refund a launch or pause the loop. Individual cancellation isn't available after a worker finishes. Closing the dashboard never stops a worker.

**Zellij (optional):** From Pi inside Zellij, run `/ralph workers zellij` for one read-only summary pane. It shows activity, task, model, time, usage and a short assignment preview for completed workers. Run `/ralph workers zellij sessions` instead (or alongside it) to open one transcript pane per **active or new** worker. Joining mid-run shows the assignment and recent activity immediately, not earlier raw tool output. Panes append completed model replies, steering messages, tool calls and outputs, and final status. Use Zellij scrollback to inspect it after completion. This opt-in can show sensitive source contents and edits on screen; the pane itself creates no extra log, does not reconstruct earlier workers, and never shows hidden reasoning or provider internals. Turning panes off does not disable normal session saving. At most 32 transcript panes may be open, with up to 512 KiB of output per worker. Close a pane without affecting its worker, or run `/ralph workers zellij sessions off` to disable and close all transcript panes. Both kinds of pane close on Pi session end or reload and require `zellij` and `node` on PATH. Neither enables delegation or starts model requests.

**Follow a run:** The compact tool view shows up to three active workers, with the same worker IDs as `/ralph workers`. For example, `#2 6 req · review · Waiting for model · last: Reading app.ts` means worker 2 is on its sixth model request, not that six workers have launched. Open the dashboard for the selected worker’s assignment, request and tool counters, time and model. The tool collapses successful runs to counts; up to three problem rows show why workers stopped. Expand (Ctrl+O by default) for all results, including skipped jobs.

**Context settings:** In `/ralph config` → Context, **Active** shows the status bar threshold for the current model, its source and scope. Changing the save scope does not change this readout. A restored loop still using a different percentage is labeled **Active loop**. **Default threshold** shows the saved fallback and the active percentage side by side (for example, `80% · Active: 70% (Directory model override)`, or `80%→70%` in a narrow pane). Enter edits the fallback only. **Model overrides** opens on **Add model override** and lists overrides alphabetically, with the current model in bold. Use ↑/↓ to move and Enter to edit. The list shows how many entries are hidden above or below. Choose **Add model override** to search available models. Select the save scope first. Clearing a percentage removes it only in that scope: if both Directory and Global set 70%, clearing Directory still leaves Global at 70%. Exact provider/model values resolve Session → Directory/branch → Global → built-in before falling back to the default. These thresholds apply to both the parent and workers. A small window or low percentage may leave too little room for an assignment plus a reply.

**Parallel workers:** All `ralph_delegate` calls run in the foreground. Each call returns its report or checkpoint directly before the parent's next model turn. With Parallel workers enabled and Pi in parallel mode, independent calls in one assistant response can start together. A sequential tool in that response can make Pi serialize it. Use `additional` to group assignments into one batch with a shared report and checkpoint barrier. All calls share the same capacity and launch limits.

Review results before completing work or cycling. Pausing, stopping, switching sessions or reloading cancels outstanding workers. They do not restart from history.

**Worker iterations:** Workers → Worker cycling is enabled by default, with five total iterations per launch. Parent approval defaults to Every iteration. On concern pauses only for a checkpoint marked uncertain or blocked; Automatic resumes without review. Time spent waiting counts toward the original timeout. The parent, not the human, answers paused checkpoints. Prefer `continue` with focused steering when useful work remains. A concern asks for review, not termination. Use `finish` when the findings suffice or progress is genuinely blocked. For example:

```json
{"action":"decide","decisions":[{"handle":"<first>","action":"continue","steer":"Check empty input first"},{"handle":"<second>","action":"finish"}]}
```

Include every pending handle **from one batch** exactly once. Decide separate batches independently, in any order. A `decide` call waits for the next checkpoint or final report. If the dashboard cancels a paused worker, the parent can still send the original list or omit that handle. Its decision is ignored and cannot restart the worker. Cancelling the last paused worker closes the batch. Continue starts a fresh model context with progress, steering and the same scope. Finish returns partial findings. Cancel drops that worker. If a worker returns a valid final report instead of a checkpoint, Ralph delivers it (including any gaps and blocked status) without making another request. If neither format validates, Ralph reports the error and includes the last validated checkpoint, if any. Repeated progress or the iteration ceiling stops the worker with its last checkpoint. A paused batch expires on timeout, parent handoff or invalidation. The dashboard can still inspect the transcript, not resume expired handles.

**Limits and recovery:** Request and tool-call counts are informational. A worker can make multiple model requests and each request can contain multiple tool calls. The runtime deadline and model-specific token budget still apply. Pi uses the configured model’s output limit and fits it to the available context, just as in the parent session. Ralph’s context guard reserves room for a reply and, when cycling after tool use, a checkpoint; this reserve does not cap output. There is no separate byte limit on the serialized worker context. A fast worker can make many billable requests before its deadline. If incomplete, a worker can return evidence and gaps as `blocked`; a timeout or context failure can stop it before it reports. Neither failure nor a blocked report refunds the launch or undoes changes. Check the gaps or diagnostic and continue directly. Ralph does not queue a retry or split; either would mean new launches and possible cost. Get user approval before delegating the failed work again.

Use Pi with model-only tool exposure, nested permission checks (tested with 1.10.0). Workers use the session’s tool implementations through Pi, including replacements such as better-edit. No extension is reloaded. Call `ralph_delegate` directly, even in codemode-only sessions. Scripts and other tools cannot call it. Use direct sibling calls or `additional` for parallel work, not a wrapper. Missing or disabled tools are not silently replaced. If unavailable, over the limit or unsure of independence, work directly. Never change permissions, stash, reset or commit user work to enable delegation.

**Skills per assignment:** In `ralph_delegate`, choose `skills` independently for the first worker and each `additional` sibling. Use `"skills":[]` for routine reads, `"skills":["project-review"]` for a specific workflow (use exact names visible to the parent), or omit the field to inherit all visible skills. Unknown or manual-only names reject the batch before launch. The selection survives checkpoint continuation but does not carry over to new assignments. This controls the descriptions sent to the worker model, not file access. A worker with `read` can load a skill file and send its contents to the model.

**Automatic read batches:** With delegation enabled during active loop work, Ralph routes four or more direct `read` calls in one assistant response to one foreground investigation (review during goal re-evaluation). It includes the requested paths and line ranges and sets `skills: []`. The parent receives the report or checkpoint as the tool result instead of raw file contents. This can incur worker and parent model charges. Normal permissions, concurrency, launch limits and deadlines apply.

Ralph does this at most once per selected task or taskless goal phase per iteration. Read again directly for verification. Small batches, nested calls (including codemode scripts), calls alongside Ralph controls, signed or unsupported calls, and batches that cannot be admitted stay direct. No automatic dispatch in ordinary chat, while paused or during handoff. A tool error inside a worker goes back to that worker so it can correct the call or report missing evidence.

### Investigate or review

Each read assignment takes exactly `role`, `question` and `files`. Provide up to 16 starting paths or `[]` if unknown. These are suggestions, not a file access list. Workers can follow references and use normal Pi pagination. Put user constraints in `question`. **Never pass `task` to investigate or review**, even when a loop task is selected. During loop execution, use `ralph_todo {"action":"next"}` first and Ralph supplies that task automatically. Ordinary chat and approval questions need no task. Use `additional` only for independent questions; the batch waits and reports in input order. For example:

```json
{
  "role": "investigate",
  "question": "Which branch handles empty input? Cite the symbol.",
  "files": ["src/parser.ts"],
  "additional": [
    {"role":"review","question":"Which empty input cases lack tests?","files":["src/parser.ts","test/parser.ts"]}
  ]
}
```

Shared reads are fine. During active loop work without a selected task, only `investigate` during empty goal planning and `review` during a fresh re-evaluation are allowed. An investigator traces how something works; a reviewer looks for counterexamples, missing tests and unmet criteria. Review is a role, not a model: it inherits the parent model by default, and **Models** lets you choose a stronger **Review model** and thinking level without changing other roles. A review is an opinion, not verification evidence. Validate reports yourself. Workers don't get Ralph controls. They may return gaps to the parent.

### Implement directly in the shared checkout

Turn on **Enable implementation** to use `role: "implement"` for bounded coding tasks. Supply `question`, `files` (suggested inputs) and `writes` (1–16 intended outputs, including new files). Omit `additional` for one selected task. For example:

```json
{"role":"implement","question":"Fix empty input handling without changing the existing local edits.","files":["src/parser.ts"],"writes":["src/parser.ts","test/parser.ts"]}
```

Workers see **staged and unstaged changes**, including changes in their target files. They use Pi's tools directly in the parent directory. There is no private worktree, patch review step or automatic rollback. Explain existing work to preserve. After success, failure, cancellation or timeout, inspect the actual changes and run relevant checks before completing tasks or committing. Never reset unrelated work.

For several tasks in an active loop, start at the selected first open task and declare each task's number, prerequisites, exclusive resources and why it can run independently. Use explicit empty arrays when there are none. Example:

```json
{
  "role":"implement", "task":"1", "question":"Add parser regression tests.",
  "files":["src/parser.ts"], "writes":["test/parser.ts"],
  "dependsOn":[], "resources":[], "independent":"Tests the existing parser without touching settings.",
  "additional":[{
    "role":"implement", "task":"2", "question":"Correct the settings help text.",
    "files":[], "writes":["src/settings.ts"],
    "dependsOn":[], "resources":["settings-help"], "independent":"Text-only edit unrelated to the parser."
  }]
}
```

Ralph checks the contiguous prefix in scoped backlog order (proposal order in standalone chat). Missing or open prerequisites, incomplete declarations, overlapping writes, read/write overlap, resource conflicts or insufficient capacity stop the batch at that task. Task cycling or per-task commits restrict implementation to one worker at a time. Skips are reported, not queued. Do not mix role `implement` with investigation or review in a batch.

Conflict checks span live calls as well as `additional`. Declare `resources` and `independent` even on the first implementation if other implementations will overlap it. Give read workers explicit disjoint paths when running alongside writers. The checks cover declarations only. Workers share the same live files; one worker can observe another worker's edits. Run dependent steps serially and verify the combined result.

## Commit policy (`commitPolicy`)

Choose **Commit policy** in the Loop tab of `/ralph config`. It controls the
instructions Ralph gives the model, not Git permissions. It is independent of
when Ralph starts a new context and does not change per-task completion notes.

- `milestone` (new configurations): group related tasks into coherent, verified
  local commits. Commit finished work before handing off or stopping.
- `task` (older configurations and sessions without this field): commit each
  verified task separately.
- `manual`: leave staging and commits to the user, including during handoffs.

Never push, include unrelated changes, or commit unfinished or broken work.

## Cycle policy (`cycleOn`)

`/ralph config` offers the cycle policy per loop mode (task loop, goal
loop, auto loop): when a fresh iteration starts.

- `"task"` — isolate tasks in fresh contexts. Useful for independent work.
- `"budget"` — keep working in the same context across related tasks.
  A completion earns at most one continuation; an empty follow-up pauses.

New configurations default to `"budget"` in all three modes. Saved policies
and the legacy defaults for older settings are preserved. The per-model
threshold in `/ralph config` and `--ralph-max-context` are unchanged.
The active loop uses the configured value for its mode, and
changing the policy in `/ralph config` updates an active loop of that mode
immediately. Stop conditions are
policy-independent: the task loop stops on an empty backlog, the goal loop
when the goal is done, the auto loop never on an empty backlog.

With either policy, record the initial goal plan and start its first task in
the **same context**. If the model stops after planning with open work and
budget remaining, Ralph sends one continuation. An empty follow-up pauses.
Later plan growth still cycles under `"task"`. Goal re-evaluation starts
in a fresh context, as does execution after review finds gaps.

### Safety limits

`maxIterations` counts contexts started (default 10), including planning,
review, recovery and requested cycles. Recording turns don't count. Increase
it explicitly for long work. `/ralph config long-run` offers a confirmed
per-directory preset: 30 contexts, budget cycling in all modes and a stall
limit of 3, without changing your threshold. `maxStalledIterations` pauses after consecutive
handoffs without new evidence (3 for new settings, 0 to disable and for
legacy settings). New completions, new plan/review work, changes in the
bounded Git snapshot, and new self-reported experiment results can reset the
streak. This is a heuristic, not a proof of progress. Rewording a checkpoint
alone does not count. Use `/ralph resume [direction]` to clear the pause and
streak without raising the absolute limit. At exhaustion Ralph stops instead;
restart from the saved backlog.

## ralph_cycle (model-requested cycle)

`ralph_cycle { note, reload? }` forces the cycle boundary now: a
progress-recording (finish-up) turn runs next, then the context is cut and a
fresh iteration continues from the backlog. `note` (required) says why — it is
recorded in the checkpoint and shown to the fresh iteration.

- **Applying a runtime change:** after changing extension code, call it with
  `reload: true`. The extensions reload at the cycle boundary — after the
  context cut, before the fresh iteration's first request — so the reload
  never re-sends the finished iteration's long context, and the fresh
  iteration runs on the new code.
- **Breaking a loop:** when you notice you are repeating the same failing
  approach without progress, call it with a note describing the pattern. The
  recording turn forces an honest checkpoint of what was tried; the fresh
  context starts without the stuck pattern.

Each cycle costs a recording turn and one iteration of `maxIterations`; do
not cycle to avoid work. A pending cycle or a requested stop refuses the
call. With no active loop it arms the auto loop first when auto mode is "on"
(no open tasks required — the note carries the reason the fresh iteration
moves on); otherwise it fails (start a loop with `/ralph start`). After
calling it, stop working — the recording turn follows.

For a manual reload, use Pi’s `/reload` while the agent is idle. If the loop
is busy, use `/ralph pause`, wait for the turn to finish, then run `/reload`
and `/ralph resume`. Model-requested cycles with `reload: true` reload
automatically after recording progress.
