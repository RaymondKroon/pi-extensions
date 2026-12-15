---
name: pi-web-local
description: Run, restart, and debug the local pi-web dev runtime (sessiond + server on port 8504) and test pi-web plugins (browser panel + sessiond backend) against it. Use when starting/stopping pi-web, when a pi-web plugin is missing from the manifest or not loading, after editing a plugin's browser.js/server.js, or when driving the pi-web UI in the browser to test a panel.
---

# pi-web local runtime

Local pi-web is NOT systemd-managed. It runs from a `local-dev.sh` script in the pi-web local runtime directory, which starts `pi-web-sessiond` then `pi-web-server` (port 8504, host 127.0.0.1). State lives in `PI_WEB_DATA_DIR=<runtime dir>/.local/data/pi-web` (socket: `sessiond.sock`). It uses the normal pi config (the pi agent directory, `PI_CODING_AGENT_DIR`, default `~/.pi/agent`), so normal models/auth apply.

**Finding the runtime directory** (this skill stays self-contained — never hardcode it):
- From a tracked job: the job log's command line contains the `cd` into the runtime dir.
- From the running server: `readlink /proc/$(lsof -nP -i :8504 -sTCP:LISTEN -t | head -1)/cwd` (the server runs with cwd = runtime dir).
- Search: `find ~/Development -maxdepth 3 -name local-dev.sh -path '*pi-web*' 2>/dev/null`.

## Starting / restarting

1. Check `jobs` first — pi-web may already run as a tracked background job. Also check whether the user runs it in their zellij session (port 8504 busy but no tracked job → ask before killing).
2. Start as a tracked background job with a LONG kill deadline (it is a long-lived server):
   `cd <runtime dir> && ./local-dev.sh` with `background: true, timeout: 3600` (or more). A 300s deadline kills the server mid-work.
3. Wait for readiness: `curl -s http://127.0.0.1:8504/pi-web-plugins/manifest.json` returns 200.

## Plugin registration (package contract)

A pi package exposes plugins via `package.json`:

```json
"piWeb": { "plugins": [ { "id": "myplugin", "browserRoot": "pi-web", "module": "pi-web/browser.js", "serverModule": "pi-web/server.js" } ] }
```

- `id`: lowercase hyphenated, not a reserved id; browser+server modules force `machineSpecific: true`.
- The package must be listed in the pi agent settings (`settings.json` → `packages` in the pi agent directory); pi-web discovers plugins only through pi's configured packages.
- `browserRoot` must contain `module`; paths are validated (no `..`, no node_modules).

## The stale-revision trap (read before debugging "plugin disappeared")

pi-web hashes the WHOLE plugin package (minus .git/node_modules) into a revision. The sessiond records the revision when it activates the server plugin at startup; the server recomputes the desired revision from disk on every manifest request. The lifecycle reconciler (`dist/server/piWebPluginLifecycle.js`) publishes a browser plugin to the manifest ONLY when the server record is `active` AND desired revision == active revision AND health is not unhealthy.

Consequence: **any edit to any file in the plugin package** (browser.js, server.js, even a comment) makes the revision stale and pi-web SILENTLY drops the browser plugin from the manifest — the server backend keeps working, which is misleading. No error is logged.

- Diagnose: `curl -s http://127.0.0.1:8504/api/plugins` → look at the plugin's `server` block: `state`, `staleRevision`, `restartRequired`, `health`.
- Fix: restart pi-web (sessiond re-records the current revision). A browser page reload alone is NOT enough.
- Verify after restart: manifest lists the plugin (`/pi-web-plugins/manifest.json`) and `/api/plugins` shows `staleRevision: false`.

Other failure modes:
- Safe-start blocklist (a plugin that threw during activate): `pi-web plugins safe-start show` (pi-web CLI; config under the user's pi-web config dir, default `~/.config/pi-web/config.json`, or `PI_WEB_DATA_DIR`).
- Discovery errors (bad paths, bad metadata) are reported as diagnostics in `/api/plugins` → `diagnostics` and as `Skipping PI WEB plugin ...` warnings in the sessiond log.

## Testing the UI in the browser

- The app is deeply nested in shadow DOM. Walk recursively from `document` into every `el.shadowRoot`. Top element: `pi-web-app`; inside its shadow root: `workspace-panel`; inside THAT shadow root: `button.icon-tab` elements (one per plugin, `title` = plugin name). The plugin panel element appears after clicking its icon-tab.
- Button labels may use fullwidth characters (e.g. "＋ Add task") — match with `.includes`, not `===`.
- Give the app up to 60s to boot after a reload (body holds only `<pi-web-app>` while loading).
- The user may co-test in the same tab and click around: re-screenshot before acting; the active tab/session can change under you.
- Use reversible mutations for testing (add a "ZZZ TEST - safe to delete" entry, verify, delete it).
- Server-side operations can be tested directly against the plugin backend routes: `POST /api/plugin-backends/<id>/projects/<projectId>/workspaces/<workspaceId>/<op>` (see the job log for the exact shape), or with a standalone script hitting the same store the server uses.

## Quality bar for plugin code

- `node --check` on browser.js and server.js (plain JS, no build step).
- Extension unit tests: `bun test .` in the extension directory.
- After any plugin change: restart pi-web, verify manifest + `/api/plugins`, then live-test the affected UI flow.
