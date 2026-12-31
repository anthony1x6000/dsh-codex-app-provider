# dsh-codex-app-provider

A persistent LLM provider that lets DeepSeek Harness's main session **talk directly to Codex**.

> Compatible with DSH **0.3.0-rc.1+**: the session record API has moved to `@deepseek-ai/dsh-session-store`.

- **provider id**: `codex-app`
- **One long-lived `codex app-server` child process**: lazy start, singleton, auto-restart after crash
- **One DSH session = one Codex thread**: the thread id is written into the DSH session log; restarts and resumed chats both `thread/resume` back to the same thread
- **Conversation lives only in Codex's own rollout**: `$CODEX_HOME/sessions/YYYY/MM/DD/rollout-*.jsonl`; the DSH side stores only the mapping, not a second copy of the conversation
- Text deltas, reasoning, token usage, tool activity, approvals, and interrupts are all wired into DSH's chunk / session events

---

## 1. Installation

The plugin is a host component plus an optional client settings page (`dsh.client`). Install it into the target profile.

> **On Windows, prefer installing from a tarball**. `dsh plugin add <directory>` makes pnpm create a junction pointing at `F:/…`; in a profile using `nodeLinker: hoisted`, that junction's target resolves inside the profile directory and breaks (observed error: `ENOENT … profiles\<name>\F:\AI\dsh-codex-app-provider`). Installing from a packed tarball avoids this.

```powershell
# Install from GitHub (recommended; tracks main directly)
dsh plugin --profile web add github:ThreeBody6666/dsh-codex-app-provider

# Or pack first, then install
cd F:\AI\dsh-codex-app-provider
npm pack --pack-destination $env:TEMP
dsh plugin --profile web add "$env:TEMP\dsh-codex-app-provider-0.2.0.tgz"
```

After installing, **restart that profile** (`dsh.bundle.patch` changes are only composed at startup).

If you insist on installing from a directory and pnpm creates a broken junction, delete `<profile>\node_modules\<package name>` and reinstall from the tarball.

Confirm it is in the profile config tree:

```powershell
dsh --profile web --dump-config | Select-String -Context 0,3 'codex-app'
```

You should see:

```yaml
# == dsh-codex-app-provider
- id: codex-app
  name: dsh-codex-app-provider
```

Then select `Codex (App Server)` in **Settings → Models**, or set the default model directly in config (see below).

---

## 2. Configuration

`cordis.patch.yml` writes no config by default; everything uses the defaults below. To change something, override it in the profile's `cordis.patch.yml` (`config` replaces the whole object, it is not deep-merged):

```yaml
- id: codex-app
  config:
    command: codex
    codexHome: 'C:/Users/me/.codex'
    cwd: 'F:/work/project'
    sandboxMode: inherit
    approvalPolicy: inherit
```

| Key | Default | Meaning |
|---|---|---|
| `command` | `codex` | Codex executable. Can be a bare name (resolved via `PATH`), an absolute path to an `.exe`, or a `.cmd`. See “Executable resolution” below |
| `codexHome` | unset | `CODEX_HOME`. When unset, Codex's own default is used (`%USERPROFILE%\.codex` on Windows). **History visibility depends on this directory** |
| `cwd` | unset | Working directory for the Codex thread. When unset, the DSH session's `cwd` is used (recommended) |
| `models` | unset | Models the picker offers; edited from **Settings → Models**. Unset = every model Codex reports. A list is an exact allowlist, in order |
| `displayName` | `Codex (App Server)` | Name shown in the model picker |
| `defaultContextWindow` | `200000` | Used only when the window is unknown. The real value comes from `thread/tokenUsage/updated.modelContextWindow`; until a turn reports it, from `$CODEX_HOME/models_cache.json`. DSH compacts by this number |
| `maxOutputTokens` | `0` | 0 = do not materialize `maxTokens` to DSH. A positive value is exposed as `defaultMaxTokens` |
| `startupTimeoutMs` | `30000` | `initialize` handshake timeout |
| `requestTimeoutMs` | `120000` | Timeout for a single control request (`thread/*`, `turn/start`, `model/list`) |
| `shutdownGraceMs` | `3000` | SIGTERM→SIGKILL grace period on dispose |
| `recordLimitBytes` | `8192` | Truncation limit for a single activity record (command output, diff, plan) |
| `sandboxMode` | `inherit` | `inherit` / `read-only` / `workspace-write` / `danger-full-access`; deployment-level override |
| `approvalPolicy` | `inherit` | `inherit` / `ask` / `never`; deployment-level override |
| `networkAccess` | `true` | Allow network access inside `workspace-write` sandboxes (for `gh`, `git`, etc.). `read-only` always stays offline |
| `bridgeTools` | `lazy` | Scope of DSH tools exposed to Codex via `dynamicTools` + `item/tool/call`: `lazy` (default; exposes only the two minimal meta-tools `dsh_tool_search` and `dsh_tool_call` to discover and call tools on demand, greatly reducing token overhead; `bridgeToolNames` can expose additional tools directly) / `plugins` (skips core tools that duplicate Codex built-ins, keeping plugin tools and cross-route tools such as `subagent`) / `all` / `none` |
| `bridgeToolNames` | `[]` | Tool names explicitly passed through directly under `bridgeTools: plugins` / `lazy` |
| `denyBridgeTools` | `[]` | Tool names or `prefix*` patterns to exclude |

### Approval mode mapping

DSH's two axes map directly onto Codex's two axes:

| DSH sandbox mode | Codex `SandboxPolicy` |
|---|---|
| `read-only` | `{ type: 'readOnly', networkAccess: false }` |
| `workspace-write` | `{ type: 'workspaceWrite', writableRoots: [session.cwd], networkAccess: config.networkAccess }` (default `true`) |
| `danger-full-access` | `{ type: 'dangerFullAccess' }` |

| DSH approval policy | Codex `AskForApproval` | Approval request handling |
|---|---|---|
| `never` | `never` | No prompt; `decline` under `read-only`, `accept` otherwise |
| `ask` | `on-request` | Forwarded to DSH's `approval.request()`; `allowed-once→accept`, `rejected/unavailable→decline`, `cancelled→cancel` |

`inherit` follows the `sandbox/mode` / `approval/policy` events in the session log; when neither is present it uses DSH's conservative defaults (`workspace-write` + `ask`). **`read-only` always denies command execution and file-change approvals**, regardless of approval policy.

### Executable resolution

On Windows, `codex` is an npm `.cmd`/`.ps1` shim, so `spawn('codex')` fails with `ENOENT`. `resolveCodexCommand()` resolves in this order and **does not need a shell**:

1. The config value is an absolute path and exists → use it directly (`.exe` uses `shell:false`; for `.cmd`, first try to find the native `.exe` behind it)
2. Bare name → scan `PATH`, preferring `codex.exe`
3. Found a `.cmd`/`.js` shim → look up `node_modules/@openai/codex/.../vendor/<triple>/bin/codex.exe` (native binary, `shell:false`, safe even with spaces in the path)
4. None of the above works → only then fall back to `cmd.exe /d /s /c "…"`

The startup log prints the resolution result:

```
[codex-app] codex command resolved: C:\...\codex.exe (source=npm-shim-native, shell=false)
[codex-app] codex-cli 0.177.3
```

---

## 3. How it works

```
DSH session  ──(plugin:codex-app/thread record)──►  Codex thread id
     │                                                 │
     │  turn/start(input = unseen messages)             │
     └──────────► codex app-server (long-lived singleton) ──────────┘
                        │
                        ├── item/agentMessage/delta      → text-delta
                        ├── item/reasoning/*Delta        → reasoning-delta
                        ├── thread/tokenUsage/updated    → usage + contextWindow
                        ├── item/started|completed(tool) → DSH tool card
                        └── turn/completed               → finish
```

**Codex gets what it has not seen.** Its thread already holds the history, so a resumed turn sends only the unanswered user messages (images and file paths included) plus any turns another provider served in between. A fresh thread — the first turn, after `/codex-fresh`, or when Codex no longer has the old one — is seeded with the whole DSH conversation. Messages queued while a turn runs are sent into it with `turn/steer`.

**DSH's system prompt is not forwarded**, except the `AGENTS.md` instructions, which go to Codex as `developerInstructions`. Codex runs its own tools; DSH records them as tool cards and never executes them again.

**GitHub CLI credentials and network access reach Codex shell commands.** `workspace-write` passes `networkAccess: true` by default (matching DSH's own `workspace-write` file policy) so tools like `gh` and `git` can reach GitHub using `~/.config/gh/hosts.yml`; set `networkAccess: false` to block sandbox networking. Codex also filters environment variables whose names contain `TOKEN`, so `GH_TOKEN`, `GITHUB_TOKEN`, and `GH_ENTERPRISE_TOKEN` are added to Codex's shell allowlist whenever present in the DSH process environment while other key, secret, and token variables remain filtered.

**Live context occupancy and compaction visibility.** Each `thread/tokenUsage/updated` notification updates the latest usage stamped onto subsequent tool-call pairing `assistant/message` events (so DSH's context meter and token usage update live during long multi-tool turns instead of staying blank until `turn/completed`) and appends a `request/context` event whenever Codex reports a different `modelContextWindow`. Codex's own subagents get the same in their child sessions. Codex `contextCompaction` items are logged as `plugin:codex-app/item` records without resetting the Codex thread.

**What is in the session log**: tool cards, plus 4 kinds of `plugin:` records, none visible to the model, all with `ignorable: true` (required by DSH's persistent reader for unknown event types):

| Record type | Content |
|---|---|
| `plugin:codex-app/thread` | `threadId` / `sessionId` / `cwd` / `model` / `rolloutPath` / `lastTurnId` / `createdAt` |
| `plugin:codex-app/turn` | Turn start and terminal state (`status`, `durationMs`, errors) |
| `plugin:codex-app/item` | Summary of command execution, file changes, MCP calls, plans, diffs (truncated to `recordLimitBytes`) |
| `plugin:codex-app/approval` | Requested / resolved and decision for each approval |

Conversation text is **not** stored here — see the assertion `no conversation text is stored in the DSH session log` in `scripts/selftest.mjs`.

**DSH compaction is Codex's own compaction.** When DSH compacts a session (`/compact`, idle or pressure), the provider runs `thread/compact/start` on the session's thread, so the thread id and the warm cache stay. Codex keeps its condensed history encrypted, so DSH's checkpoint is a short recap of the newest messages, cut without a model call; it is only read when another provider takes over or the thread is lost. A failed compaction fails with `NATIVE_COMPACTION` and leaves the thread as it was. A failed `thread/resume` starts a new thread only when Codex reports the old one missing.

**Auxiliary call isolation**: one-off LLM calls such as `session-title` (with `options.purpose` or without `sessionId`) run on a temporary thread with `ephemeral: true` and are deleted with `thread/delete` afterward, never polluting the session thread.

---

## 4. Known limitations

1. **DSH tool bridging uses the experimental `dynamicTools` protocol**: startup enables `capabilities.experimentalApi = true`, passes the filtered DSH tools in `thread/start`, and executes them through `ctx.tools.execute()` in `item/tool/call` (preserving DSH sandboxing, approvals, and image returns). Because Codex `thread/resume` does not accept new `dynamicTools`, existing threads keep the tool snapshot from when they were created; adding or removing plugins requires a new session to take effect. Codex's built-in shell / `apply_patch` / MCP are still executed by Codex itself.
2. **DSH's system prompt is not forwarded**, only its `AGENTS.md` instructions.
3. **The session price is an estimate.** Codex reports tokens but no price, so `lib/stats.js` applies OpenAI's published standard API rates; a model missing from that table shows `price n/a`. Title and compaction calls are not counted.
4. **One Codex thread, one model**. Switching models sends `thread/resume` + a `model` override to the same thread; Codex allows it, but older turns in the history were still generated by the old model.
5. **A forked DSH session inherits the parent session's thread** because the mapping record is copied with the fork seed. For independent history, delete that session's `plugin:codex-app/thread` record or create a new session.
6. **`thread/read` returns an empty `turns`**; this is known Codex behavior. To see history you must `thread/resume` (which is what the provider does internally).
7. **`item/permissions/requestApproval` always grants empty permissions** (equivalent to denying extra grants), and `account/chatgptAuthTokens/refresh` and `attestation/generate` return JSON-RPC errors. `item/tool/call` routes by `threadId` to the current turn, allows only the tools permitted by this turn's `bridgeTools`, and returns results to Codex as `inputText` / `inputImage`.
8. **A turn in flight when a crash happens is lost**: the DSH-side turn fails with `STREAM_CLOSED`; retrying resumes the same thread, but output already produced by half of that turn in Codex is not replayed into DSH. That is the cost of storing history only in Codex.

---

## 5. Verification

### 5.1 Self-test (drive the provider directly, without starting DSH)

```powershell
cd F:\AI\dsh-codex-app-provider
node scripts/selftest.mjs
```

It asserts three things (plus 30+ projection/usage/record assertions):

1. The second turn can correctly reference the first turn's content → context is continuous
2. After `thread/resume`, `turns` is non-empty and `agentMessage` text can be read
3. The rollout file exists, is non-empty, and contains the thread id and conversation text

The script creates a temporary `CODEX_HOME` (copying `config.toml`, `auth.json`, and so on from the real `~/.codex`; it does not write to your real home) and removes it when finished. Pass `--keep` to keep it on disk.

### 5.2 Resilience self-test

```powershell
node scripts/resilience.mjs
```

Covers: policy mapping, self-healing after killing the process and resuming the same thread, abort→`turn/interrupt`, and approval responses.

### 5.2b Host contract self-test (requires host packages to be resolvable)

```powershell
node scripts/link-host.mjs      # Link the host's @deepseek-ai/* packages into this directory's node_modules (development only, not packaged)
node scripts/contract.mjs
```

Asserts: the shape of `name`/`inject`/`Config`/`apply`, the defaults of `Config({})`, rejection of invalid values,
every method the adapter exposes that the runtime calls, consistency between `providerInfo().id` and the registered route,
and that `CodexLlmError`'s `code`/`failure` are own properties read by the runtime classifier.

### 5.3 Run in a real host

```powershell
# Temporary overlay specifying provider / model
@'
- id: agent-default-model
  config:
    provider: codex-app
    model: aihub/gpt-6.2-astra
- id: codex-app
  config:
    command: codex
    sandboxMode: read-only
    approvalPolicy: never
'@ | Set-Content $env:TEMP\codex-app.yml -Encoding utf8

dsh --profile headless --patch $env:TEMP\codex-app.yml --json "Say exactly: PING-OK"
```

Expected: `{"type":"text","text":"PING-OK"}`.

### 5.4 Verify “Codex desktop / CLI can see the history”

This is the plugin's core selling point; verify it as follows:

1. Note the `CODEX_HOME` used by the provider (the `codexHome=` line in the startup log, or the `codexHome` you configured).
2. Chat for a few turns in DSH.
3. Open the Codex desktop app with the same `CODEX_HOME`, or use a `codex` CLI logged in with the same identity:

```powershell
# List threads using the same CODEX_HOME (you can see conversations produced in DSH)
$env:CODEX_HOME = 'C:\Users\Lenovo\.codex'
codex resume            # Interactively select a past thread

# Or inspect the rollout files directly
Get-ChildItem "$env:CODEX_HOME\sessions" -Recurse -Filter rollout-*.jsonl |
  Sort-Object LastWriteTime | Select-Object -Last 5 FullName,Length
```

4. Select the thread produced by DSH; you should see user / assistant messages matching those in DSH.

> **Note**: the desktop app and DSH must point to **the same `CODEX_HOME`**. If DSH runs with a temporary home (for example, the self-test script), the desktop app cannot see it — that is expected.
>
> `thread.path` returned by `thread/resume` may carry a `\\?\` long-path prefix; the provider strips it before comparing, and manual checks should normalize it first.

---

## 6. Directory structure

```
dsh-codex-app-provider/
├─ package.json           # dsh.bundle.patch points to cordis.patch.yml; host-only, no dsh.client
├─ cordis.patch.yml       # Top-level array: - insert: [{ id: codex-app, name: dsh-codex-app-provider }]
├─ lib/
│  ├─ index.js            # Plugin entry: name / inject / Config / apply
│  ├─ app-server.js       # Newline-delimited JSON-RPC over stdio; routes responses by id, notifications by method, and answers server requests
│  ├─ supervisor.js       # Single shared process, started on load + crash self-healing
│  ├─ adapter.js          # LlmAdapter implementation: stream / resolveModel / listModels / approvals
│  ├─ binding.js          # session ↔ thread mapping (plugin records) + activity records
│  ├─ mirror.js           # Follows a thread past its turn: subagents.js, jobs.js, stats.js (price)
│  ├─ policy.js           # DSH permission modes → Codex sandbox/approval
│  └─ codex-command.js    # Resolve the codex executable (Windows shim → native exe)
└─ scripts/
   ├─ selftest.mjs        # Three assertions: two-turn conversation + resume + rollout
   ├─ resilience.mjs      # Crash self-healing / interrupts / approvals
   ├─ contract.mjs        # Host contract shape checks
   └─ link-host.mjs       # Development helper: links host packages into this directory (not packaged)
```

---

## 7. Troubleshooting

| Symptom | Cause / fix |
|---|---|
| `codex app-server failed to start: ENOENT` | `command` resolution failed. Set `command` to the absolute path of `codex.exe`, or confirm `codex --version` runs from `PATH` |
| `MISSING_CREDENTIAL` is unrelated to Codex | That is an error from DSH's default provider; point `agent-default-model` at `codex-app` |
| Turn immediately fails with `CODEX_TURN_FAILED` and a 401 | There is no `auth.json` in `CODEX_HOME`. Use the real `~/.codex`, or put `config.toml` + `auth.json` there |
| Replies go off topic (for example, always talking about some skill) | Check whether DSH context injection is being treated as the prompt; `lib/input.js` already filters `runtime-context`/`skill-catalog`/`<system-reminder>`. If problems remain, set `DSH_CODEX_APP_DEBUG=1` to inspect the projection log |
| Desktop app cannot see history | The two sides have different `CODEX_HOME` values |
| Context breaks in DSH | Check whether the session log has `plugin:codex-app/thread`; if it is missing, the session was treated as an auxiliary call (`purpose` non-empty) or never ran as a main session |

---

## 8. In the DSH interface

- **Settings → Models → Codex**: one checkbox per model Codex reports, saved without a restart.
- **Usage pill under the composer**: 5-hour and weekly plan usage while the session uses Codex; click it for reset times. Served from `GET /codex-usage.json` and to other plugins as the `codexUsage` service.
- **Tool cards**: commands, patches, MCP calls, web searches, bridged DSH tools and plan updates.
- **Subagents**: each turn of a Codex subagent is stored as a DSH child session under its parent, with its conversation and tool cards. Newer models do not report the task they hand over, so those sessions show the agent's name instead.
- **Background commands**: a command Codex leaves running when its turn ends becomes a DSH job (`codex-task-…`) with live output; killing the job stops the command. A command also survives stopping the turn, and is listed the same way.
- **Session price (est.)**: in the usage pill, subagents included. A ChatGPT plan is not billed this way.
- **Warm start**: Codex starts when DSH loads the plugin, not on the first message.
- **Questions**: Codex's `requestUserInput` opens a DSH question. Secret questions are left unanswered, because DSH logs answers.
- **Commands**: `/codex-login`, `/codex-login status`, `/codex-fresh`.
- **Settings → Plugins → Codex App Server**: read-only load status.

`settingsNs` must stay equal to the row id `codex-app` in `cordis.patch.yml`; otherwise the Models page hides the provider.
