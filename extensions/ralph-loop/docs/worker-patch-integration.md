# Applying multi-file worker candidates

**Decision:** Keep multi-file and new-file candidates review-only on Pi 1.10. A future host-backed integration needs authorization for the whole manifest before its first write, plus create-only semantics and honest partial-failure reporting. This design does not enable a new write path.

## What the current host can guarantee

`worker-candidates.ts` stores a reviewed diff, immutable before/after text and its task and checkout anchors. `worker-patches.ts` checks that the diff reproduces the intended bytes in a private index; `git apply --check` against the real checkout does not write or authorize anything. The one-file adapter in `worker-read.ts` calls Pi's real nested `edit`: it pins the reviewed arguments through permission hooks and rechecks the task and checkout when Pi consumes them. Even a failed edit outcome is not proof of no write. The parent must inspect the checkout after interruption or failure. Pi's built-in `write` creates directories and opens the destination for replacement, not exclusive creation.

| Option | Result |
| --- | --- |
| Sequential nested Pi `edit` / `write` calls | Each operation enters Pi's policy, but the second denial comes after the first write. `write` can overwrite an intervening creation. Do not use for candidate acceptance. |
| Check all paths, then `git apply` or write files from Ralph | A Git dry run and an active-tool lookup are not path grants. A hook probe is not a transferable authorization and there is no lock between checking and applying. Do not use. |
| Prepare a private worktree and review a complete candidate | Already available for review without mutating user files. Keep this fallback. Merging or copying the private tree into the live checkout would still need permission; do not make that implicit. |
| Host-owned manifest authorization and guarded application | Preferred future capability. It can cover every path before mutation and report precisely which operations completed; Pi 1.10's existing nested edit/write APIs do not expose this contract. |

[Codex's `apply_patch`](https://github.com/openai/codex/blob/main/codex-rs/apply-patch/src/lib.rs) uses a host filesystem backend and carries an `AppliedPatchDelta` on failures. Borrow its explicit progress receipt, not its approval model or the assumption that a patch tool makes workspace changes atomic.

## Proposed host contract

1. **Freeze what was inspected.** Before requesting application, bind the exact candidate (path, operation, expected old bytes or absence, and reviewed new bytes) to the current session, selected task fingerprint, checkout identity, HEAD, branch, expected index/status and integrated siblings. Allow regular text-file modifications and create-only files under existing directories initially. Reject modes, renames, deletions, case collisions, ignored outputs, links and changes outside declared paths. Keep original reads and permission policy in the real checkout.
2. **Authorize every operation before writing any.** Ask Pi's host policy to authorize the immutable batch (or one-shot per-path grants aggregated by the host). Existing deny rules must apply to the real destination and the underlying edit/create operation, not just the name of a new batch tool. Carry grants through the committing backend; expire them on revocation, cancellation, reconfiguration or stale scope. If any grant is unavailable, denied, mutated or invalidated before the first write, leave every path untouched. Never emulate this by executing built-in tools against a scratch directory or asking `tool_call` listeners for pretend grants.
3. **Revalidate at the mutation boundary.** After all permission waits and before writing, recheck task and checkout anchors and every expected input, including originals that aren't edited. Apply only the reviewed bytes. Require exclusive create semantics for an absent file and a backend that can safely check and replace an expected existing file under its concurrency contract. Check path and parent directory identity at use, not only while building the manifest. A preflight `stat`, atomic per-file rename, advisory lock or `git apply --check` cannot by itself protect against uncoordinated external writers; without a host guarantee, leave the candidate review-only. Do not claim multi-file filesystem atomicity.
4. **Handle failure without overwriting user work.** Stop at the first unexpected condition. Report whether no mutation occurred, the batch was fully applied, or the result is partial/indeterminate; include remaining and applied paths if known. Reinspect exact current bytes and Git status before drawing conclusions. Never auto-retry, reset, roll back from snapshots, or move to the next sibling on partial/uncertain application. Invalidate the handle and remaining queue; keep the task open and ask for review of the current checkout. No success until all expected bytes, the unchanged inputs and the expected unstaged status are verified. The parent still runs tests before completing the task; applying a candidate never stages or commits it.

A safe incremental first step would be a host-provided single-path **create-only** primitive with ordinary Pi path policy and no-clobber semantics. Do not substitute Pi's current replace-capable `write` for that primitive. Supporting combinations of edits and file creations still requires the batch contract.

## Gates before expanding acceptance

| Test in real Pi with a scripted provider and temporary Git fixture | Required outcome |
| --- | --- |
| Two edits, one new file, and a mixed edit/create candidate | Inspect exact complete diff first; authorize all destinations; apply only the expected bytes and leave the index untouched. Run checks in the parent. |
| Deny the first or last path; revoke permissions during approval; tamper with a target or payload | No mutation anywhere and no usable capability. A second call cannot reuse old approval. |
| Create a target while approval is pending or just before installation; change an original, parent directory, symlink, task, sibling bytes, branch, index or HEAD | Reject drift without clobbering user data. Injections between individual file writes cannot silently overwrite a newly changed target. |
| Cancel or inject I/O failure before the first write, between files, and after the final write before the host reply | No false success, unsafe rollback or replay. Record accurate applied/pending/unknown paths; subsequent siblings do not run. Verify what happened in the actual worktree, not just the tool result. |
| Post-application verification finds unexpected bytes, dirty paths, or a failing parent check | Keep the task open, preserve edits and require review. No staged files, automatic commit or approval. |

The current suite already rejects unsupported new-file/multi-file acceptance without calling a host writer and covers single-file denial, task and checkout drift, cancellation, revocation and argument mutation. It also checks the case where a real Pi edit writes, but its result reports failure: the edit remains unstaged, the task remains open, and the handle cannot replay the write. These are regression gates, not evidence that the future batch backend is safe.
