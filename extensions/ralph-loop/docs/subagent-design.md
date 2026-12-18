# Ralph: delegating work to subagents

**Status: implemented, opt-in.** See [configuration and tool examples](ralph-backlog.md#delegation-ralph_delegate-opt-in) for everyday use. Tested with Pi 1.10.0, Bun 1.4 and local Git. No live model or paid-provider test was performed.

## Decision

Ralph owns the loop. A worker gets a fresh model conversation, completes one bounded assignment and exits. Delegate the work, not the authority to mark it done. There is no Plan object, worker task status, background scheduler, durable worker queue or recursive delegation.

The parent selects tasks, integrates changes, runs checks, writes the backlog, checkpoints, requests decisions and claims the goal. The user approves the goal. A reviewer can find a missing case, not replace the fresh re-evaluation or the parent's verification. The worker's report, file contents and proposed diff are untrusted data.

Use a worker when its answer should be much smaller than the material it has to read. Prefer direct tools for a single lookup, small edit, unknown file scope or tasks that must build on uncommitted changes. A single worker isolates context; only concurrent batches can overlap work. Neither guarantees lower cost.

## Four delivered stages

1. **One read worker.** `investigate` traces a question, `review` seeks counterexamples. Workers can only read files explicitly named by the parent.
2. **Parallel reads.** Multiple independent questions about the selected task can share inputs. One failed answer doesn't invalidate another. Results are delivered together in request order.
3. **One implementation worker.** Under a separate permission, propose text changes in a private Git worktree. Only the parent can inspect and accept a candidate.
4. **Parallel implementation.** The parent proposes a contiguous group of tasks. Ralph validates the group and permits only the safe prefix. Workers start from one base; the parent integrates one at a time.

```text
parent → ralph_delegate → check grant, phase, scope, model and capacity
                       → reserve and persist each charge before awaiting
                       → isolated conversations ↔ permission-checked reads
                                                 + private edits if allowed
                       → recheck assignment → compact reports / handles
parent → inspect → accept or discard → verify in checkout → complete → next
```

## Settings, models and resource limits

Only interaction with the **Workers** tab in the Pi TUI's `/ralph config` changes the in-memory settings. For two readers, enable Delegate work and Parallel workers, set Maximum workers to 2, and leave Allow candidate patches off. No worker setting is loaded from disk, even from the agent directory: projects and models can write files there. Legacy `workers-*.json` files are ignored. All grants, limits and model selections reset to defaults (delegation off) on session start, including resume from disk, reload and rollover. Same-session context cuts keep them. Pi, the UI, loaded extensions and the host runtime must be trusted; Ralph does not sandbox a compromised host or a parent with arbitrary code execution.

All models and thinking levels inherit by default. Override with a `provider/model` in the scoped Pi registry. Models resolve once per dispatch; neither worker nor caller can set a provider or override policy via tool parameters. Authentication belongs to Pi. An unavailable model, unsupported thinking level or missing reader reports failure rather than forcing a fallback. Model selection authorizes data transmission to that provider, including a different provider if explicitly selected.

`delegation.ts` owns one worker pool per Ralph session. `maxAgents` defaults to 3, not including the parent; disabling parallelism reduces effective capacity to 1. Slots are reserved synchronously before any worker starts, not queued. Lowering the cap doesn't evict running workers. Permitted starts consume the per-task allowance (default 3) even on failure. `workerLaunches` is saved in parent state under stable task IDs or distinct planning/re-evaluation keys. It survives handoffs, resume, reload and rollover. Before deletion or archival the backlog records the highest issued ID in existing metadata. Adding and merging tasks allocate above it, so even identical replacements cannot inherit a handle, prerequisite identity or launch charge. Editing, moving or reopening the same task retains its ID. There is no launch allowance per iteration. A new loop has new counters.

`maxIterations` counts parent contexts only. `maxStalledIterations` still evaluates normal progress at handoff; launches and reports don't count as progress. These are not spending limits. A worker has a timeout (default 300 seconds), at most 8 model requests and 16 tool calls, up to 2,048 output tokens per request and a conservative serialized context limit (64,000 bytes or less depending on the model). The monotonic deadline starts at slot reservation and includes Git preparation, model requests, edits, candidate validation and batch delivery. Git runs asynchronously and is killed on cancellation before private-tree cleanup. Elapsed time includes preparation, not just model calls. Results over deadline at delivery are discarded, including while waiting for siblings. A timeout aborts the worker, not the parent. The host asks supported providers for zero automatic retries. Providers and permission hooks are outside Ralph's control: an ignored abort cannot authorize another worker step, but remote billing or processing might continue.

## Context and permissions

`worker-assignment.ts` checks loop state, scoped task ID, title, live goal and phase. A task-less investigation requires empty planning, and a task-less review must start in re-evaluation. The worker gets only the relevant goal, task or phase checkpoint, the parent's question/constraints and file scope (up to 16 files, 2,000 question characters and 12,000 serialized assignment characters). The caller must summarize applicable user instructions in the question. Oversized assignments fail rather than silently dropping criteria. No parent transcript, unrelated sibling instructions, role-specific extension loading or shared worker session.

`worker-runner.ts` calls `ctx.modelRegistry.streamSimple` with an explicit tool list. No shell, browser, network tools, backlog access, recursive calls or project code execution. `worker-read.ts` requires Pi's nested tool API and an active built-in `read`, rejects replaced readers and runs each read through `ctx.executeTool` under normal parent permission hooks. Pre-1.10 hosts without this API can run Ralph but cannot delegate. A denied read fails that assignment. No direct read fallback. The parent must locate files first; workers do not search or enumerate directories independently.

Pi 1.10's `tool_call` handlers share one mutable input, which Pi does not re-validate after the handlers run. A registered fence pins the reviewed `path`, `offset` and `limit` on that input: an earlier handler that rewrites the arguments is blocked before the built-in read runs, and a later handler cannot unpick the properties (a sloppy rewrite fails silently, a strict one throws and the host fails the call). Each pinned access re-verifies the active built-in reader and file identity, aborting only that call. Nested reads serialize, so the in-flight event is the only candidate the fence can match. The fence is attached for the whole delegate call, so a worker's later sequential reads stay pinned; only the call's teardown or a cancellation detaches it. Delivery fails closed on a blocked or thrown hook, a lost reader, a changed file stamp or nontext content.

Paths are explicit, relative, printable ASCII and reject hidden segments, traversal, ambiguous separators, common secret names and certain non-text formats. Reject symlinks, hard links and oversized inputs. Check file identity before and after the nested call and on every pinned input access. Limit a read to 150 lines and about 8,000 characters. These restrictions are not a secret scanner or an OS sandbox. A permitted source file could contain secrets. Trust the parent, host extensions and local filesystem; do not enable this on a hostile, concurrently manipulated filesystem. Only delegate material the chosen model may receive.

`worker-tool.ts` exposes one sequential, model-only parent tool. Pi keeps it visible even in codemode-only sessions and excludes it from `ctx.executeTool`. If the host still lists the worker as callable, Ralph refuses before reservation. Parallelism is internal to the batch. Pi 1.10 reports a script lookup of `tools.ralph_delegate` as a missing member, not as a nested call. With delegation enabled, that diagnostic alone earns no continuation. Actual parent reads, computations and watchdog accounting still apply.

Neither the delegation call nor its nested Pi operations count as parent work, including late reads after cancellation. They cannot satisfy the continuation or loop-escape guards, advance the recording watchdog or turn a clean no-work stop into a new iteration. Only the compact validated report (`answer`, `evidence`, `gaps`) and host metadata come back, not the transcript. A worker report is at most 4,000 characters, with an 8,000-character shared report allowance excluding labels, diagnostics and handles. Progress and final results identify role, task/phase, model, thinking, elapsed time and activity. Token counts sum reported totals per worker request once, not reasoning tokens again. Missing totals, incomplete calls and ambiguous all-zero price tables are shown as unknown. These estimates are informational, not the user's subscription bill or a second charge in the parent context.

## Candidate isolation and acceptance

`worker-patches.ts` requires clean Git status, records checkout identity, branch and HEAD, and creates a private bare repository plus detached worktree under the agent directory. It references the base object database for reading; refs, worktree registration and index are private. It materializes only declared, regular, byte-identical UTF-8 files from that revision (up to 256 KiB per file). No project checkout hooks, smudge checkout, test commands, package installs or worker commits. Unsupported repositories, encodings, paths or permissions require direct work.

The host prepares the workspace; the model reads original files through the same Pi permission checks as read-only workers. Existing files must be read before editing. The only edit operation replaces one unique exact match in a declared output or creates a new file. Edits are not visible through subsequent base-file reads. The worker cannot delete, rename, change permissions or stage user files. The host checks the resulting paths and bytes, generates a diff of at most 16,000 bytes and proves it reproduces the intended bytes in a private index. Temporary trees are removed in `finally`. Before new implementation work, recover only marked dead-process directories in private storage. Do not prune worktrees in the user's repository.

`worker-candidates.ts` stores candidates in memory only. Inspect the complete diff before accepting its opaque handle. Before inspection and application revalidate the assignment, base, declared inputs, integrated siblings and status; run `git apply --check` before unstaged application and verify applied bytes. The checkout edit goes through Pi's nested, active built-in `edit` (including path permissions), never a direct Git write. Pi has no transactional multi-path permission check and its `write` can overwrite an intervening creation. Accept only one existing nonempty LF text file without BOM; other diffs are review-only.

Pin the reviewed arguments in Pi's mutable `tool_call` input. Pi 1.10's built-in editor consumes that input after **all** permission handlers and checks the nested abort signal before file access. Reading the edit path synchronously rechecks the active editor, assignment, Git root, branch, HEAD, status, inputs and earlier siblings; on drift Ralph aborts just that edit. This can briefly block on Git during acceptance. Use direct work with other tool pipelines. Watch the target for intervening writes and check exact bytes after editing. This guards permission waits, not races with external writers once the editor has consumed the path. Like direct Pi edits it is not a filesystem lock.

On interruption or failed post-check inspect the checkout. Never reset, stash or roll back user edits. Rejected, stale and conflicting candidates cannot mark work done. Verify actual behaviour in the integrated checkout with parent tools and record the outcome in the normal task completion note. These notes are self-reported, not machine verification receipts. On failure keep the task open, checkpoint and resolve directly. A handoff loses unused handles, not applied work.

## Parallel implementation policy

`worker-batch.ts` checks dispatch-time declarations, not a permanent parallel flag. Take a contiguous prefix of open work items in scoped order beginning with the selected first task. Resolve display numbers to IDs. Require explicit `dependsOn`, `resources`, `files`, `writes` and `independent` for every proposal. Every prerequisite must be done already. Shared reads are allowed, but reject write/write and read/write overlaps in either direction, including case and ancestor aliases, and shared exclusive resources. If tasks depend on the same contract even through different files, name the contract as a shared resource. Parent judgment is still necessary: no static check proves semantic independence.

Example: #1 changes parser tests, #2 fixes unrelated settings help, #3 updates a parser fixture consumed by #1. Dispatch #1 and #2, leaving a third slot idle. If #1 needs #3's new fixture, reorder the backlog and finish the fixture first. Never send dependent steps as independent questions.

Only budget cycling and non-task commit policies permit parallel implementation. Reserve an estimated 6,000 parent tokens per sibling for integration; unknown or low headroom restricts execution to one. Task cycling, per-task commits or serial mode take precedence over throughput. Each admitted worker uses the same base. A failed preceding worker prevents offering later patches. Inspect and apply in backlog order, then check, complete with a note, and select the next task. The next candidate requires the earlier tasks still done with completion notes, no intervening HEAD change and exactly the expected prior integrated bytes. Discarding drops the remaining queue. Check combined behaviour after integration.

## Cancellation and recovery

Stopping, pausing, a pending decision, a handoff, shutdown, reload, disabling delegation or revoking patch permission invalidate the batch generation, cancel active workers and clear pending candidates. Escape propagates through the tool signal. Late replies cannot wake the loop. Use the ordinary parent checkpoint to preserve verified findings, not raw reports. The parent remains responsible for decision/DND policy and verification. Worker cancellation does not grant permission to continue an interrupted parent turn.

## Verification results

- `bun test .`: 729 passed across 13 files, including mock-provider Pi sessions, codemode exposure and clean stops, task and prerequisite replacement, permission-time checkout drift, cancellation, deadline and temporary Git tests, plus nested-read fence regressions: argument redirection, mid-flight reader revocation, one tampered read among concurrent shared reads and a redirected sequential read after the first read settled. TypeScript 5.9.3 `--strict --skipLibCheck --noEmit --allowImportingTsExtensions --moduleResolution bundler --module esnext --target es2023 index.ts` passed. The optional additional `--noUncheckedIndexedAccess` flag still reports the same 42 existing diagnostics in `backlog.ts` and `index.ts` as before the review fixes.
- With Pi 1.10 codemode enabled, a rejected worker lookup plus a clean stop made three parent requests and no worker requests. A direct investigation in codemode-only mode made three parent and two worker requests. Neither case triggered a recording turn. A script that also read a parent file did trigger one.
- In a temporary Git repository with 16 implementation workers, 15 shared inputs and a one-second timeout, all 16 mock requests began 631–674 ms after reservation. Separate fake-clock tests forced expiry during setup, model calls, candidate construction and delivery.
- On Node 24.18.0, Pi 1.10's built-in editor with a simulated permission hook completed 50/50 temporary-file edits through the permission adapter, including its truncate/write sequence. In a separate 50 runs with a user addition injected before the edit, all were blocked and the additions survived. This is not a guarantee of atomicity against concurrent filesystem writers.

## Reproducible transport benchmark

Run `RALPH_BENCH=1 bun test index.e2e.test.ts -t 'worker transport benchmark'`. The local OpenAI-compatible endpoint drives a real Pi session, scripting the same fixture reads directly or through one worker. It returns an expected answer only after seeing every required source fragment. All six cases delivered the expected answer with zero context cuts. The following is one local run, not a latency or quality prediction.

| Fixture | Mode | Parent message growth (bytes) | All request bodies (bytes) | Requests | Synthetic tokens | Elapsed (ms) |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| Three-file route trace | direct | 13,529 | 105,543 | 5 | 550 | 71 |
| Three-file route trace | worker | 795 | 89,464 | 7 | 770 | 44 |
| Missed width requirement | direct | 7,971 | 74,725 | 4 | 440 | 30 |
| Missed width requirement | worker | 762 | 73,131 | 6 | 660 | 28 |
| Trivial lookup | direct | 461 | 47,507 | 3 | 330 | 13 |
| Trivial lookup | worker | 709 | 60,356 | 5 | 550 | 23 |

Parent growth is the serialized message byte difference between first and last parent requests, not a tokenizer estimate. Total request bytes include schemas, repeated context and all worker calls. Time runs from the first mock request to receipt of the final parent request. The mock reports 100 input + 10 output tokens on every call regardless of content, so synthetic totals test accounting only. Delegation reduced parent growth for larger fixtures but added two requests and made the trivial lookup worse. Real reasoning quality, wall-clock speedups, caching, pricing, billed tokens, remote cancellation and model-specific tool behaviour remain unmeasured.
