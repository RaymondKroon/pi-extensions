# better-bash

Wait discipline for pi's `bash` tool. (Formerly `require-bash-timeout.ts`.)

## What it enforces

1. **Mandatory, capped timeouts.** Every foreground `bash`/`powershell` call
   must specify a `timeout` (seconds), hard-capped at the configured
   foreground cap (default 300s, see [Configuration](#configuration)).
   Timeout-less calls and over-cap calls are blocked with a reason so the
   model retries correctly.
2. **No `sleep`, no busy-wait loops.** A quote/comment/heredoc-aware parser
   extracts the command name at every command position (subshells,
   `$(…)`, backticks, wrappers, here-docs) and blocks `DISALLOWED_COMMANDS`
   (currently `sleep`) and no-op spin loops (`while :; do :; done`).
3. **Tracked background jobs.** The `bash` tool is overridden to accept
   `background: true`: the command is spawned detached (own session,
   output appended to a log file in the temp dir) and the call returns
   immediately with a **job id, pid, and log path**. The extension owns the
   spawn, so it reaps the child and knows the **exit code** — no `$!`
   parsing, no `/proc` guessing by the model. With `background: true` the
   `timeout` parameter becomes the job's kill deadline (exempt from the
   cap). Job metadata is saved per session and restored after extension
   reload/resume. On Linux, restored PIDs are checked against their saved
   boot ID and `/proc` start-time token before signaling, including when a kill
   deadline fires; unverifiable PIDs are never signaled. If the process exits
   while pi is offline, its exit code may be unavailable, but its status and
   log remain recoverable.
4. **No manual backgrounding.** Bare `&` operators, `$!`, and daemon
   launchers at command position (`nohup`, `disown`, `setsid`) are blocked
   with a reason steering the model to `background: true` —
   fire-and-forget jobs lose their pid and exit code. Not flagged: `&&`,
   the `&>` / `N>&M` redirections, and `&` inside arithmetic
   (`$((…))`, `((…))`).
5. **`wait_for` / `alarm` / `jobs` tools** for waiting on background work
   without busy-waiting:
   - `wait_for` — block (up to the poll cap) until a job finishes (`job: N`) or
     a shell condition exits 0 (`command`). Pass **exactly one** of those
     fields and omit the other entirely: a displayed job `j22` means
     `job: 22` (job ids start at 1); for a condition, pass only `command`.
     Job waits report the exit code and, on failure, the last log lines.
     The timeout defaults to, and is clamped to, `pollWaitSeconds`.
   - `alarm` — schedule a later wake-up (timed, job-based, or
     condition-based, with `list` / `cancel` / `repeat`) so the agent can
     do other work.
   - `jobs` — use `{"action":"list"}` to show this session's recoverable jobs
     (status, pid, runtime, exit code, log path), or
     `{"action":"kill","jobId":N}` to SIGTERM a job's whole process tree.
     Kill IDs must be positive integers; zero is invalid.

## Configuration

The caps are configured in `better-bash.json` (flat JSON, keys optional):

| Key | Default | Meaning |
|---|---|---|
| `foregroundCapSeconds` | `300` | Hard cap for foreground `bash`/`powershell` `timeout` values |
| `pollWaitSeconds` | `300` | Default and maximum for `wait_for` timeouts and alarm `delay`/`timeout` |

- **Global:** `~/.pi/agent/better-bash.json` (the agent directory)
- **Project:** `.pi/better-bash.json` — honored only in trusted projects and
  wins over the global value, key by key

Missing files, malformed JSON, and invalid values (non-numeric, `< 1`) fall
back to the default for that key. The caps are resolved per session and
embedded in tool descriptions, so a config change takes effect on extension
reload or restart. Unlike the foreground cap, over-cap wait values are
**rejected with a reason** (the model must lower them or split the wait);
`repeat` alarms ignore `timeout` and are unaffected.

```json
{
  "foregroundCapSeconds": 600,
  "pollWaitSeconds": 300
}
```

## Condition guards

Shell conditions are one-shot tests re-run every `interval` seconds. To
keep them honest, `better-bash` audits them:

- **Entry guard** — disallowed commands (`sleep`) and busy-wait loops are
  rejected before any waiting starts.
- **`pgrep -f` / `pkill -f` self-match audit** — the polling shell runs as
  `sh -c <condition>`, so its own command line contains the pattern; a naive
  `! pgrep -f "cargo test"` can therefore *never* be true. The pattern is
  tested against the polling shell's command line and blocked with an
  explanation (bracket patterns like `pgrep -f 'cargo[ ]test'` pass).
- **Multi-match audit** — a `/proc/*/cmdline` scan errors when the pattern
  matches more than one process (ambiguous boolean), listing every pid.

Prefer `job: N` for jobs started via `background: true` — it is immune to
all of the above. For processes you did not launch, recommended completion
checks are `[ ! -d /proc/$PID ]` or a marker file the job writes when done.

## Testing

```sh
bun test .
```

Covers the command-name parser, the backgrounding detector (`&`, `$!`,
arithmetic/redirect/quote/heredoc cases, fuzz), the daemon-launcher
detector, busy-wait detector (including the bare-`)` regression and a
3000-case fuzz), pgrep pattern extraction, the self-match and multi-match
audits (live decoy processes on Linux), the condition guards, and the
`better-bash.json` config resolution (global/project merge, trust gating,
invalid-value fallbacks).
