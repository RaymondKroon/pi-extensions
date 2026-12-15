# Ralph: context cycling and verification

**Status: implemented design.** See `ralph-backlog.md` for the current tool and command reference. The live-model benchmark below is a follow-up, not a measured result. Scope: cycle policy, context limits, verification, iteration accounting and prompt simplification. No new loop mode or second agent is required.

## Decision

Keep related work in one context. Start fresh for goal review, when context gets expensive, or when recovery requires it. Preserve per-task completion records independently of the configured commit policy. A task boundary, a context boundary and proof of correctness are three different things.

Design for **one task spanning several contexts**. Example: context 1 records the plan, reproduces the failure and writes a regression test. Context 2 implements a partial fix and isolates a remaining edge case. Context 3 fixes the edge case, verifies and completes the task. The next task can start in context 3 only if there is headroom. There is no target number of tasks per context.

## 1. Make budget cycling the default

- For new configurations use `cycleOn: { tasks: 'budget', goal: 'budget', auto: 'budget' }`. Preserve `task` for independent work and users who want per-task isolation. Do not enable auto mode by default.
- Start the first task in the planning context under both policies. A clean stop after recording the initial plan earns one same-context continuation if budget remains. Keep the boundaries execution → re-evaluation and re-evaluation → execution if gaps are found. Adding tasks during execution is not a phase change. Retain the fresh review even if there is context to spare. It is a second look, not independent proof.
- Keep task loops stopping on an empty scoped backlog, auto loops not inventing work when empty, and goal loops requiring user approval. A stop, pause, pending decision, provider error or user abort never authorizes another work turn.
- Use the existing checkpoint field for interrupted tasks in **all new loops**. Do not rewrite acceptance criteria to reflect partial progress. Planning and review with no current task use `ralph_goal checkpoint`. `next` returns the full task checkpoint. Updating a checkpoint alone does not force a cycle.

### Mid-task handoff: resume the work, not the conversation

**State.** Keep unstarted tasks exactly as they are in SQLite. Preserve each task's original body and acceptance criteria. Persist `activeTaskId` in loop state when an active loop selects work via `next` or records a checkpoint. Use the database ID internally, not the displayed position. On resume validate the backlog, scope, task identity and open status, then resolve the current display number. If the task was removed, replaced, completed or moved out of scope, invalidate the pointer; never attach the checkpoint to a positional successor. Respect an explicit user reprioritization. If no task is selected, use normal `next`. A chat-only auto run must first save unfinished work as a self-contained task. A task-less goal phase uses the goal checkpoint.

**Write early.** After a costly discovery, a failing reproduction or a partial fix, the model can replace the active task's checkpoint without ending the iteration. When the configured context threshold is reached, refresh the checkpoint only if something changed. Use a short, single, self-contained note (existing 600-character guideline), not a chain of summaries. Keep still-relevant constraints and failed approaches when replacing it. The model supplies intent and findings; Ralph supplies task identity, iteration, Git revision and a bounded list of changed paths when available. Do not copy diffs or test output into the note.

Example checkpoint for a hypothetical change:

```text
Done: added regression in index.test.ts. Continuation guard partly changed in index.ts, uncommitted.
Known: iteration baseline still includes task A when B stops empty. Resetting that baseline breaks phase detection.
Check: bun test index.test.ts -t 'empty follow-up' fails (second nudge).
Next: track new completions per agent run; rerun that test, then the suite.
```

**Cut safely.** Re-read the saved checkpoint before discarding context. For work in progress require a durable checkpoint or explicit confirmation that the saved one is current. If saving fails, retain the previous note, retry once if safe, otherwise pause visibly without cutting. After an unexpected interruption, label the last durable note potentially stale. Leave partial edits in the same working tree; never auto-stash, reset or commit broken code. A changed HEAD, changed files or different worktree means reconcile the referenced paths before trusting the note. A checkpoint is not a backup of edits.

**Read narrowly.** In the fresh prompt include the objective, applicable user constraints, active task's current number, title, acceptance criteria, latest checkpoint and working-tree warning, plus a count of remaining tasks. Reuse the `next` formatter rather than asking the model to fetch the same details twice. Do not inject all open tasks, prior logs or the conversation. If a body is too large, point to full task detail and require reading it before completion. Start by checking the named files and reproducer, then take the recorded next step. Clear the active pointer on completion. `next` now selects the next task normally.

### Fix the continuation guard before changing defaults

`agent_settled` currently checks completions against the **iteration** baseline before sending `continue-loop`. Once task A completes, that condition can stay true across subsequent empty runs while task B is open. Those nudges do not consume `maxIterations`.

Keep the iteration baseline for phase detection and summaries. Separately track newly completed task IDs for the current agent run. After a clean stop with open work, send at most one continuation for fresh completions, consuming them before dispatch. Do not nudge again for the same completion on reload, duplicate settle or a no-op follow-up. If a prompted continuation does nothing, pause with the next task and a reason. Keep the existing one-shot human-input continuation separate. Never treat a read-only tool call as completion.

## 2. Keep the existing configurable context threshold

Keep `/ralph config`, `contextThresholds`, the provider/model → `__default__` fallback, the existing built-in default and `--ralph-max-context` unchanged. No second threshold, model-specific presets, automatic tuning or settings migration.

- Below the configured threshold, save useful findings as checkpoints without forcing a context reset. Token consumption alone does not change the user's setting.
- At the configured threshold, reuse `queueCycle('context-limit')` and the existing finish-up turn, including the deferred path when blocked or paused. Keep idle auto interception unchanged. The threshold requests a handoff at a safe boundary, not a guaranteed token ceiling.
- Keep `ralph_cycle` for intentional handoffs, repeated failure and runtime reload. Preserve its note and reload request. Do not add a second cycle when a threshold and a phase change coincide.

Extract a pure policy function in `cycle-policy.ts` returning one action, not an event handler that dispatches messages. Feed it observations from streaming, tool completion and settle. `index.ts` retains side effects. Priority: respect stop/pause/error/approval and existing queued cycles; honor terminal backlog states; handle explicit recovery, phase or task boundaries; check the configured context threshold; only then consider a continuation. A deferred handoff may be **recorded**, never delivered, while blocked. At the actual cut reread the backlog to select the next phase. Reset continuation credits on a fresh context, not on reload or rollover of the same iteration.

## 3. Verify each goal in the way it requires

A goal can require visual inspection, manual interaction, scripted checks, or a combination. **No script is required for a visual goal.** Keep acceptance criteria in the user's goal; no special syntax or repository configuration is needed to request a visual review. During re-evaluation, report the evidence for each criterion and who assessed it. Do not infer success from a shell transcript, the existence of a screenshot or a model's confidence.

### Visual and manual review

Example goal: “On the checkout page the order total and Pay button must remain visible together with the keyboard open on mobile.”

1. Reproduce the specified state in the running product when authorized and possible. A vision-capable model can inspect the rendered result using available browser or screenshot tools. Record the view, device or viewport, steps, expected result and what was actually observed. Compare with a supplied reference if relevant. Reading CSS or inspecting a desktop screenshot does not establish behavior with a mobile keyboard open.
2. If the criterion fails, keep the goal open and add or reopen the work needed. If the model cannot inspect it, or the outcome needs human judgment, mark it **awaiting human review** and give concise reproduction steps. Do not invent a pass. If the user specifically requires model inspection or a captured artifact, missing evidence is a blocker, not a reason to silently substitute manual review.
3. Extend `ralph_goal complete` with optional `observations` alongside the existing `note`. Each entry names a criterion, `visual` or `manual` method, `model-observed` or `needs-human` status, steps, expected result, and actual observation or reason for deferral. An optional local evidence reference can point to a screenshot or recording. The tool cannot set a human verdict. Persist observations with the claim so they survive reload and rollover. Plain notes remain valid for existing goals.
4. A claim is a **request for review**, not completion. With no open tasks or known failures and all required scripts passing, a claim may contain human-only checks. `/ralph review` lists these first, with steps and any evidence. Show model observations separately from script results. `/ralph approve` explicitly accepts the displayed manual checks and goal together; `/ralph reject <reason>` reopens the goal with the feedback. Keep the existing approval gate even in DND. No extra approval round is needed.

Example `/ralph review` for the goal above:

```text
Awaiting human review — mobile checkout
Open checkout on a phone, focus the address field and leave the keyboard open.
Expected: the total and Pay button are visible together without scrolling.
Model observed: both visible at 390 × 844 without the keyboard.
Not verified: keyboard-open state; desktop emulation could not reproduce it.
Scripts: none configured.
```

Keep evidence local and optional by default. Never upload or commit captures automatically. Use sanitized test data. For attached evidence, store a durable reference and content hash, not image bytes in every prompt. Flag changed or missing evidence in review; require replacement before approval if the artifact was mandatory. Record the tested build or revision when available and flag mismatches. Manual-only review must also work outside Git.

### Optional scripted checks at goal claim

Configure trusted, user-selected checks per repository via `/ralph config`, stored outside the worktree and keyed by canonical repository root. Example configuration fragment:

```json
{
  "goalChecks": [
    { "id": "tests", "argv": ["bun", "test"], "timeoutSec": 180 }
  ]
}
```

When no scripts are configured, skip the runner and label plain notes **model-reported only**. Visual and manual observations remain available. No automatic discovery or execution of commands from a backlog, model message or checked-in config. Show the command and working directory when enabling it; even fixed commands can execute changed project code. Only enable for trusted projects. DND does not grant permission.

When `ralph_goal complete` is called with required scripts configured:

1. Validate the existing open-goal, zero-open-tasks and nonempty evidence requirements. Run checks only during re-evaluation. Reject concurrent claims.
2. In `verification.ts`, run the configured argument vectors directly, sequentially, at the repo root, with timeout and cancellation. No interactive input, automatic dependency installation or retries. Report a bounded failure excerpt to the model. Persist only check ID, command identity, exit status, duration and repository fingerprint, not raw output or environment variables.
3. Bind results to the goal text, check definitions and source snapshot (Git HEAD plus staged, unstaged and non-ignored untracked content, not just `git status`). Compare before and after the checks. If the snapshot cannot be established, changes, or a check fails, times out or is cancelled, leave the goal open. Explain which check failed or why the result is stale. Cancellation pauses; a failing check allows repair or a new task. Never silently downgrade required checks.
4. Reopen the backlog after the asynchronous run and recheck the goal and open tasks before claiming. Save a structured receipt with the claim in the same backlog transaction. `/ralph review` displays machine results separately from the model's explanation of criteria not covered by tests. Only the user can approve.
5. At `/ralph approve` compare the source, goal, check definitions and open-task count again. Reject stale approval without discarding evidence; offer `/ralph reject` to reopen and reverify. Never rerun commands as a side effect of approval. Existing claims without a receipt remain reviewable as legacy evidence.

For goals with required scripts, require a Git worktree with a fingerprintable source set; keep Ralph's own mutable database outside that set. Ignored build artifacts and external services are not covered by the fingerprint. A passing suite is evidence about that snapshot, not proof the tests are adequate. Review the diff against the original goal, including weakened or removed tests.

### Task-level policy

Keep task completion lightweight: require an outcome and verification note for new active loops, allow an explicit `not applicable: <reason>` for non-executable work, and label these notes as self-reported. Preserve manual backlog editing and reopen behavior. Avoid running the full suite on every small task. If task-only users need enforcement, reuse the same runner for opt-in task checks in a later release. Do not make a second model a prerequisite.

## 4. Separate the safety cap from stalled work

A task can legitimately need five contexts. Count every fresh start against an absolute cap, but only count **consecutive handoffs without evidence of progress** toward a stall. Neither counter replaces the same-context continuation guard in §1.

| Setting | Proposed behavior |
| --- | --- |
| `maxIterations` | Absolute contexts started per loop, including planning, review, recovery and model-requested cycles. Keep 10 as the standard default; benchmark 30 as an explicit long-run preset. Never raise it automatically. |
| `maxStalledIterations` | Pause after 3 consecutive unproductive handoffs in a new loop. Configurable in `/ralph config`; 0 disables this additional guard for legacy or intentionally continuous workflows. |

### Score once at the handoff

After recording succeeds and before cutting context, compare the durable result with the iteration baseline. Persist the verdict, reason and counter alongside the iteration number. A duplicate settle, reload or rollover must neither double-count nor erase it. Do not score individual tool calls, recording turns, interrupted saves, user pauses, provider errors or pending decisions.

- **Reset to zero** for a newly completed work item, a substantive plan or review result, a new relevant source/test change, a newly passing check, or a new reproducible finding. A finding can be negative: a failing fixture or a specific experiment that rules out an approach can move the task forward without a commit.
- **Increment** if nothing new survives the handoff. Rewording a checkpoint, repeating an unchanged failure, changing a timestamp, merely switching tasks, or requesting a fresh context is not progress. Do not count reopening and re-completing the same unchanged task twice.
- **Evidence, not another model call:** use task IDs, relevant content hashes and check results when available. For investigation-only work, let the checkpoint cite a concrete experiment and observed result; label that signal self-reported. Compare normalized evidence with prior handoffs for the same task or goal phase, not just the previous note. This is a stall heuristic, not verification or permission to claim success. The absolute cap bounds false positives for progress.

For example, five contexts on task 4 yield: new reproducer → partial fix → unchanged failure → unchanged failure → newly passing regression. The stall counter reads `0, 0, 1, 2, 0`; the absolute counter advances by five. A third unchanged failure instead would pause before starting context six.

### When a limit is reached

Show `context 5/30 · task 4 · stalled 2/3` and the last verdict in the status detail. At the stall limit, preserve the checkpoint, pause before dispatching another context and show the repeated result and proposed next step. Explicit human resume resets only the stall streak; automated nudges and DND cannot resume it. At the absolute cap, save the handoff and stop with the next phase and exact restart command, even if progress was made. This takes precedence over a stall pause. Never skip review or auto-approve. Warn when the remaining budget cannot fit review; in `task` mode show the minimum contexts implied by the plan.

These limits bound fresh starts, not time or spend. Measure elapsed time and token use alongside stall false positives before changing defaults.

## 5. Shorter, state-specific prompts

Give the model the objective, relevant constraints, evidence requirements and the next decision. Let it choose the implementation approach. Put mechanical rules in Ralph's state transitions and tool results rather than asking the model to remember them. Keep the automated sender label, user instructions, approval, decision and DND rules, applicable test requirements and configured commit policy (never push).

### What changes

- **`prompts/iteration.md`**: share the execution instructions across task, goal and auto loops. Render only the active phase. Planning should cover the acceptance criteria in independently verifiable pieces, not require every task to fit one context. Execution should start with the selected task or resume packet, not a general repository review. Keep the auto-mode fallback to the user's request when no task exists; never invent work.
- **Remove the default “externalize” instruction** from all execution branches. A checkpoint is the default place for work in progress. Do not prescribe project skills, extensions, documentation changes or a reload as memory management. Keep explicit user requests and project documentation requirements. Shorten the `ralph_cycle` tool description in `index.ts` too: explain when a cycle or reload is needed, its cost and how to hand off, without suggesting the model build its own tools.
- **`context-note*.md`**: give the reason for the new context in one line. For interrupted work, show the resume packet from §1 once. Ask for targeted validation of the recorded state rather than a full restart. On loop escape, include the failed approach and ask for a different one.
- **`close-step.md` and `ralph_todo complete`**: give one consistent next action. For example, with a pending commit: “Commit the verified change locally, then stop” for task isolation, or “Commit the verified change locally, then continue with the next open task” under budget cycling. Never tell the model to both stop immediately and commit, or to start another task at a phase boundary. Ralph chooses the action from the live policy; do not repeat it in several templates.
- **`finish-up.md` and `context-checkpoint.md`**: request only missing handoff information. Save task progress in its checkpoint, not its body. In task-less planning or review explicitly use `ralph_goal checkpoint`. Do not require a project-documentation update on every auto handoff. Preserve the prohibition on committing broken work or marking incomplete work done.
- **Goal review**: compare the result with the original goal rather than the completed task list. Request observations, failures and items needing human judgment as in §3. Only request checks applicable to this goal. Keep user approval separate from model assessment.

### Example rendered prompts

These excerpts omit the automated prefix, supplied task or goal data and applicable decision rules. They illustrate the intended level of detail, not new user-facing commands.

**Resume an interrupted task**

```text
Continue task 4 from the checkpoint above. Check the named files and failing
example against the current worktree. If the checkpoint still holds, take the
recorded next step. Verify the acceptance criteria before marking it complete.
```

**Hand off unfinished work**

```text
Save progress on task 4 with ralph_todo checkpoint. Include what changed,
what you verified, any failed approach worth avoiding and the next step.
If the saved checkpoint is current, confirm that instead. Leave the task open.
Stop after recording; do not start new work.
```

**Review a goal**

```text
Check the original acceptance criteria against the result. Inspect the running
product for visual criteria where possible. Record what you observed and what
still needs human judgment. Reopen or add work for known failures. Otherwise
submit the evidence for user review with ralph_goal complete.
```

## Compatibility and delivery

1. **Continuation safety and baseline measurements.** Add a regression test for one completion followed by two empty settles. Record cycle reason, tasks per context, recording turns, verification failures and elapsed time in test traces. No new telemetry service.
2. **Policy and handoffs.** Extract the decision function, add task checkpoints, then switch cycle policy defaults for new configurations only. Keep existing stored policies, including legacy missing/default settings, on their prior behavior. Leave context threshold settings untouched. Restore in-flight sessions with their original policy, cap and handoff format. Default missing legacy `maxStalledIterations` to 0; never infer a past streak from old notes. Offer an explicit preset in `/ralph config` for existing users. Update `docs/ralph-backlog.md`, CLI help and status displays.
3. **Goal checks.** Add visual/manual observations, review output, optional script runner and receipt storage in `backlog.ts`; cover database load/save, migration, claim, withdrawal and replacement. Update the re-evaluation prompt and tool reference to distinguish observations, pending review and verified script results. Do not accept model-written receipts or human verdicts. Only run scripts when explicitly configured.

4. **Prompt simplification.** Deliver the prompts alongside the corresponding behavior, with a separate review of rendered output. Remove the skill/extension recommendation independently of new runtime features. Never instruct a model to use an observation field or handoff capability before it exists.

### Acceptance tests

- `prompt-template.test.ts` / `index.test.ts`: render all five iteration variants, both cycle policies, DND on/off and each handoff reason. Assert one consistent next action across prompt and tool result; no duplicate task details, unsolicited skill/extension creation or blanket repository reread. Check task-less checkpoints and visual-only reviews. Compare rendered token counts for the same inputs and retain critical constraints even if longer.
- `cycle-policy.test.ts`: per-model threshold and fallback, CLI override, unknown usage, threshold crossing during a phase change, last task, model swap, stop and exhausted budget. One action per event; no duplicate recording turn.
- `index.test.ts` / `index.e2e.test.ts`: one task spanning three execution contexts with no completion in the first two; reordered or removed task; failed checkpoint save; unexpected changes between contexts; 12 small tasks with ample headroom; isolated `task` policy; no-op follow-up; pause/Escape/provider error during crossing; reload and rollover; partial task body unchanged; threshold crossing during task-less review; approval cannot be bypassed.
- Stall accounting: five productive contexts on one open task; repeated failures with paraphrased notes; new negative evidence; reset after two stalls; pause on the third; duplicate settle and rollover; explicit resume preserves the absolute count; simultaneous limits; legacy guard disabled.
- Visual/manual review: script-free goal outside Git, screenshot inspected versus merely captured, unavailable vision tools, missing required evidence, stale capture, human approval and rejection after reload, and mixed goals where passing scripts cannot override a visual failure or vice versa.
- `verification.test.ts` / `backlog.test.ts`: passing, failing, cancelled, timed-out and missing commands; changed tracked/untracked files, goal or checks; stale approvals; legacy claims; no raw output in receipts. Use fixture repositories and local stub commands.
- Compare plain Pi, current per-task Ralph and proposed budget Ralph on the same repo snapshots and model settings. Include a coupled refactor, independent fixes and a goal with a deliberately failing regression. Repeat runs; assess with held-out tests and diff review first, then compare time, tokens, repeated reads and interventions. Do not trade a higher false-completion rate for fewer cycles.
