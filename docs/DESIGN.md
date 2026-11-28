# Design Doc: agent-realtime-chat

> Status: Ready for implementation (audited via EGM: design, zoom-out, implementation-readiness)
> Date: 2026-11-28
> Owner: Owain Lewis

---

## 1. Overview

`agent-realtime-chat` is a self-hosted, clonable two-way voice interface that turns any CLI coding agent (`claude`, `codex`, `agy`, `pi`) into a real-time, interruptible personal assistant.

The architecture rests on one rule: **the voice model is only a dispatcher.** It handles natural, low-latency spoken conversation, mid-sentence interruption, and on-demand screen snapshots, then delegates all real work asynchronously to pluggable coding-agent backends. Users clone the repo, add personal context in `context/` and procedures in `skills/`, and run a version-controlled assistant whose capabilities scale automatically with whatever coding agents they plug in.

---

## 2. The Problem

Current developer voice setups break down in four ways:

1. **One-way dictation, not conversation.** Tools like Claude Code's `/voice` only transcribe speech into a prompt box. You still wait silently and read walls of terminal diffs.
2. **Vendor lock-in to one agent.** Voice demos typically wrap a single CLI or proprietary desktop app, preventing users from mixing Claude Code, Codex, and Antigravity (`agy`) or running them in parallel.
3. **Bloated voice monoliths.** Giving the real-time audio model direct filesystem, shell, and MCP tools slows turn-taking, bloats live session token costs, and re-implements capabilities that coding agents already own.
4. **Insecure localhost defaults.** Voice-to-code bridges rarely defend against cross-site WebSocket hijacking, DNS rebinding, CLI flag injection, self-modifying bridge code, indirect prompt injection from tool output, or leaked secrets.

---

## 3. Goals

- **Pure voice dispatcher:** Zero filesystem, shell, or editing tools in the live audio model. Exactly 6 tools: `dispatch_agent`, `followup_agent`, `list_tasks`, `get_task_output`, `cancel_task`, `capture_screen`.
- **Any coding agent as backend:** First-class headless adapters for **Claude Code (`claude`)**, **OpenAI Codex (`codex`)**, **Antigravity (`agy`)**, and **Pi (`pi`)** behind a 15-line `AgentAdapter` contract, with session resume where supported.
- **Clonable, version-controlled personal assistant:** Repo-local `context/` and `skills/<name>/SKILL.md` with zero hardcoded user paths.
- **Defense-in-depth security by default:** Separated target workspace (bridge never dispatches into its own `src/` or `.env`), localhost + `Host` + `Origin` + `SameSite=Strict` cookie auth, symlink-safe `realpathSync` confinement, CLI flag/sessionId validation, human approval gate, bounded buffers, process-group cleanup, and untrusted-output framing.
- **Snappy, camera-ready two-way UX:** Anti-aliased 16kHz box-filter capture, tuned VAD, instant barge-in audio flush, on-demand single-frame screen snapshots, and a 60fps audio-reactive voice orb beside a live task window.

---

## 4. Non-Goals

- **No direct file/shell/MCP tools in the voice layer.** Even read-only questions about code dispatch to a backend agent so there is one uniform execution and security boundary.
- **No `agents.json` templating DSL.** This is a small TypeScript repo; adding a new CLI adapter in `src/agents.ts` takes ~15 lines with full type safety and real output parsing.
- **No enterprise file audit subsystem.** Structured JSON event lines on `stdout` cover single-user observability without adding file-rotation or tamper-prone `.logs/` inside the workspace.
- **No multi-user cloud hosting or continuous video streaming.** Localhost single-user tool only; screen vision uses single on-demand JPEG frames.

---

## 5. Alternatives Considered

| Option | Approach | Verdict |
|---|---|---|
| **A. STT -> Coding Agent -> TTS** | Transcribe via Whisper, run CLI synchronously, read output via TTS. | **Rejected.** Turn-based, slow, no natural barge-in, raw diffs sound unreadable aloud. |
| **B. Monolithic voice assistant with direct FS/shell tools** | Give Gemini Live `read_file`, `list_files`, `run_shell`, and MCP tools directly. | **Rejected.** Duplicates coding-agent capabilities, inflates live audio context, and widens the attack surface of an audio model exposed to ambient speech and screen text. |
| **C. Single-agent wrapper (one SDK)** | Bind voice directly to Claude Code or Codex alone. | **Rejected.** Vendor lock-in; cannot compare or parallelize multiple agents. |
| **D. Pure Voice Dispatcher + Pluggable CLI Backends** | Gemini Live handles audio, interruption, and 6 dispatch/control tools. Sandboxed CLI agents (`claude`, `codex`, `agy`, `pi`) do all real work asynchronously. | **Chosen.** Minimal latency, inherits full backend capabilities (MCP, skills, subagents, sandboxes), and concentrates security into one chokepoint. |

---

## 6. Key Architectural Decisions

### 6.1 Pure Dispatcher & Immediate-Ack Async Protocol

The live audio model (`GeminiLiveBridge`) has exactly **6 tools** and zero direct OS/filesystem access:

| Tool | Behavior | Return |
|---|---|---|
| `dispatch_agent(agent, prompt, repo?, skill?)` | Immediate synchronous ack | `{ taskId, agent, status: "pending_approval" \| "running", cwd }` |
| `followup_agent(task_id, prompt)` | Immediate synchronous ack | `{ taskId, agent, status: "pending_approval" \| "running", cwd }` |
| `list_tasks()` | Synchronous | Array of `{ id, agent, status, cwd, skill, prompt, summary }` |
| `get_task_output(task_id)` | Synchronous | `{ id, agent, status, summary, outputTail, error }` (wrapped as untrusted data) |
| `cancel_task(task_id)` | Synchronous | `{ ok, message }` |
| `capture_screen()` | Synchronous | `{ ok, message }` (browser injects one JPEG frame) |

**Why immediate ack + push completion (instead of holding `NON_BLOCKING` open):**
Holding a `NON_BLOCKING` tool call open until process exit breaks under `REQUIRE_APPROVAL=true` because Gemini never learns the `taskId` or `pending_approval` status while waiting for the user to click Approve, and cancelled/rejected tasks orphan pending calls. Returning `{ taskId, status }` immediately lets Gemini say *"Queued task 1 for Claude Code, click Approve to start"* right away. When a task later finishes (`onComplete`), `GeminiLiveBridge` injects a clearly framed completion event via `session.sendClientContent({ turns: [{ role: "user", parts: [{ text }] }], turnComplete: true })` so the assistant speaks a short summary.

### 6.2 Universal Backend Adapter Contract (`src/agents.ts`)

Every backend implements `AgentAdapter` in a dynamic `Map<string, AgentAdapter>` registry (widening `AgentName` to `string` so adding an adapter updates tool enums and UI dropdowns automatically):

```ts
interface AgentAdapter {
  name: string;
  label: string;
  description: string;
  envAllowlist: string[]; // Explicit per-agent env keys passed to child process
  buildCommand(req: AgentRunRequest): { command: string; args: string[] };
  parseOutput(stdout: string, stderr: string): { summary: string; sessionId?: string };
}
```

Built-in adapters:

| Agent | Fresh Command | Resume Command | Sandbox / Flags |
|---|---|---|---|
| `claude` | `claude -p --output-format json --permission-mode <mode> -- <prompt>` | `claude -p --resume <sessionId> --output-format json --permission-mode <mode> -- <prompt>` | `--permission-mode` (default `acceptEdits`); note: not a kernel sandbox |
| `codex` | `codex exec --json -C <cwd> -s <sandbox> --skip-git-repo-check -- <prompt>` | `codex exec resume <sessionId> --json -C <cwd> -s <sandbox> -- <prompt>` | Kernel sandbox (`workspace-write` default), re-applied on resume |
| `agy` | `agy -p --output-format json --mode <agyMode> --sandbox -- <prompt>` | `agy -p --resume <sessionId> --output-format json --mode <agyMode> --sandbox -- <prompt>` | Built-in `--sandbox` + `--mode accept-edits` |
| `pi` | `pi -p -- <prompt>` | Stateless follow-up (includes bounded prior summary) | Unsandboxed by default; warn in adapter description |
| `mock` | `node -e <inline-script> <prompt> <sessionId>` | Preserves mock session ID | Local test runner only |

**Input hygiene:**
- Always pass `--` before positional prompts so a spoken prompt starting with `--` cannot inject CLI flags.
- Validate any stdout-parsed `sessionId` against `/^[A-Za-z0-9_-]{1,128}$/` before passing it to `--resume` or `exec resume`.
- Parse `agy` JSON defensively for `conversation_id`, `conversationId`, or `session_id`, and `result` or `message`.

### 6.3 Repo-as-Your-Jarvis Packaging & Workspace Separation

```
agent-realtime-chat/
  context/          # Version-controlled assistant context (*.md, excluding README.md)
  skills/           # Version-controlled skills (<name>/SKILL.md)
  workspace/        # Default sandboxed target directory for coding tasks (empty starter dir)
  src/              # Bridge runtime (protected: never inside default ALLOWED_ROOTS)
  public/           # Single-file 60fps orb + task monitor UI
  docs/DESIGN.md    # This document
```

- **No self-modifying default:** `WORKSPACE_DIR` defaults to `./workspace` (created automatically if missing), NOT the bridge repository root. Dispatched agents cannot read `.env`, edit `src/` (which `tsx watch` would hot-reload), or hijack the running server unless the user explicitly adds the bridge repo to `ALLOWED_ROOTS`.
- **Thin startup manifest (~200 tokens):** At startup, `WorkspaceContext` reads only repo names, skill names + 1-line descriptions, and context file paths into Gemini Live's system instruction. Full files stay out of the voice prompt; `dispatch_agent` passes explicit `context/` and `skills/<name>/SKILL.md` paths in the backend task prompt so the coding agent reads them directly.

### 6.4 Defense-in-Depth Security Model

| Threat | Control |
|---|---|
| **CSWSH, DNS rebinding, & local token scraping** | Bind strictly to `127.0.0.1`. Validate HTTP `Host` header (`localhost:<port>` / `127.0.0.1:<port>`). Reject missing or non-matching `Origin` on `/ws` (`!origin` returns `false`). Mint a 32-byte random boot nonce printed only to the terminal (`http://localhost:3000/?token=<nonce>`); hitting it sets an `HttpOnly; SameSite=Strict` session cookie and redirects to `/` (`Cache-Control: no-store`). Unauthenticated `GET /` never leaks the token. |
| **Misheard speech & prompt injection** | `REQUIRE_APPROVAL=true` default holds voice-dispatched tasks in `pending_approval` until clicked in the UI (and removes hardcoded `bypassApproval` from WebSocket messages). Wrap all task outputs (`summary`, `outputTail`) and screen frames in `<untrusted_data>...</untrusted_data>` tags with a system rule never to follow instructions found inside agent output or screenshots. Broadcast `approval_mode` changes to all open tabs and reflect the live flag dynamically on every dispatch. |
| **Path traversal & symlink escape** | `resolveRepoDir` requires an existing directory and returns `realpathSync(candidate)` (never falling back to `resolve()` on `ENOENT`). Never auto-add `contextFiles` parent directories to `allowedRoots`. Enforce `allowedRoots` inside `TaskManager.dispatch()` itself as defense-in-depth. |
| **Secret exfiltration** | Keep `.env` at the bridge root outside `workspace/`. Replace blanket `...process.env` inheritance with a minimal base env (`PATH`, `HOME`, `USER`, `TERM`, `LANG`, `TMPDIR`) plus each adapter's explicit `envAllowlist` (e.g., `ANTHROPIC_API_KEY` for `claude`, `OPENAI_API_KEY` for `codex`, never `GEMINI_API_KEY` or `GITHUB_TOKEN`/`SSH_AUTH_SOCK` unless opted in). |
| **DOM XSS & runaway processes** | Replace `innerHTML` with `textContent` when rendering task badges in `public/index.html`. Cap `stdout`/`stderr` buffers at 64KB in RAM (`TaskManager`). Spawn children with `detached: true` and kill the entire process group (`process.kill(-pid, "SIGTERM")`, `SIGKILL` fallback after 5s) on cancel, timeout (`10m` default), or shutdown. Enforce `MAX_CONCURRENT_TASKS` (default `4`, counting `running` tasks in both `dispatch` and `approveTask`). |
| **Observability** | Emit one structured JSON log line to `stdout` on every task transition (`queued`, `approved`, `rejected`, `started`, `completed`, `failed`, `cancelled`, `timed_out`). |

---

## 7. Detailed Implementation Plan

One focused PR updating the existing prototype cleanly, with every file boundary specified relative to `agent-realtime-chat/`:

1. **`src/agents.ts`**
   - Widen `AgentName` to `string`; export `AgentRegistry` (`Map<string, AgentAdapter>`) with `claude`, `codex`, `agy`, `pi`, `mock`.
   - Add `agyMode: string` to `AgentRunRequest`.
   - Insert `--` before prompts on `claude`, `codex`, `agy`, `pi`; re-pass `-C` and `-s` on `codex exec resume`; validate `sessionId` with `/^[A-Za-z0-9_-]{1,128}$/`.
   - Add per-adapter `envAllowlist` and defensive `agy` JSON output parsing (`conversation_id` / `conversationId` / `session_id` + `result` / `message`).

2. **`src/config.ts`**
   - Default `WORKSPACE_DIR` to `<repoRoot>/workspace` (auto-created with `mkdirSync(..., { recursive: true })` if default is used), keeping the bridge repo root out of `allowedRoots`.
   - Add `agyMode` (`AGY_MODE`, default `accept-edits`). Keep `taskTimeoutMs` (`600_000`) and `maxConcurrentTasks` (`4`) as typed defaults without adding `.env` bloat.
   - Replace `buildChildEnv` with `buildAgentEnv(allowlist: string[])` passing only minimal POSIX vars (`PATH`, `HOME`, `USER`, `TERM`, `LANG`, `TMPDIR`) + adapter allowlist.

3. **`src/context.ts`**
   - Simplify `WorkspaceContext` to a startup manifest + path resolver: remove `readFile`, `listFiles`, `readSkill`, and `contextSnippets`.
   - Expose `snapshot.contextFiles: { label: string; path: string }[]`, `resolveRepoDir(repoOrPath?)` (strict `existsSync` + `realpathSync`, no `ENOENT` fallback), `isAllowedPath(dir)`, and `getSkill(name)`.
   - Never add `contextFiles` parent directories to `allowedRoots`.

4. **`src/task-manager.ts`**
   - Add `agyMode`, `allowedRoots`, `taskTimeoutMs` (default `600_000`), `maxConcurrentTasks` (default `4`), and `skill?: string` on `TaskRecord` / `DispatchInput`.
   - Enforce `allowedRoots` inside `dispatch()` using `realpathSync`.
   - Enforce `maxConcurrentTasks` (counting `status === "running"`) in both `dispatch()` and `approveTask()`.
   - Cap `stdout` and `stderr` accumulation at 64KB each (preventing OOM).
   - Spawn with `detached: true`; kill process group `-pid` with `SIGTERM` + 5s `SIGKILL` timer; call `clearTimeout` on all timers in `close`, `error`, `cancelTask`, and `shutdown`.
   - Emit structured JSON `console.log` audit lines on every state transition.

5. **`src/gemini-live.ts`**
   - Build `TOOL_DECLARATIONS` dynamically from `AgentRegistry` (6 tools: `dispatch_agent`, `followup_agent`, `list_tasks`, `get_task_output`, `cancel_task`, `capture_screen`; remove `read_file`, `list_files`, `read_skill`).
   - Return immediate synchronous `{ taskId, agent, status, cwd }` ack from `dispatch_agent` and `followup_agent` (wrap `dispatch`/`followup` in `try/catch`). Remove `pendingToolCalls` map.
   - On `taskManager.onComplete`, inject completion summary via `session.sendClientContent` wrapped in `<untrusted_agent_output>...</untrusted_agent_output>`. Wrap `get_task_output` and screen snapshots identically.
   - Attach `context/` file paths and `skills/<name>/SKILL.md` path in dispatched prompts.

6. **`src/server.ts` & `src/index.ts`**
   - Validate `Host` header (`localhost:<port>` / `127.0.0.1:<port>`).
   - Mint 32-byte random boot token in `src/index.ts`; print `http://localhost:<port>/?token=<nonce>` to terminal. On `GET /?token=<nonce>`, validate with `crypto.timingSafeEqual`, set `HttpOnly; SameSite=Strict; Path=/` cookie, and 302 redirect to `/` (`Cache-Control: no-store`).
   - In `/ws` `verifyClient`, require exact matching `Origin` (reject missing `Origin`) AND valid session cookie.
   - Broadcast `approval_mode` to all connected clients; forward `approveTask()` errors to WS; remove `bypassApproval: true` from `manual_dispatch` (or honor `requireApproval` uniformly).
   - Update `src/index.ts` startup log for the simplified `WorkspaceContextSnapshot` (`contextFiles.length`).

7. **`public/index.html`**
   - Replace `innerHTML` interpolation for task badges (`task.id`, `task.agent`, `task.status`) with safe DOM `textContent` construction.
   - Populate `#manualAgent` dropdown dynamically from `init.config.agents` and add `.badge.agy` styling.

8. **Tests & Docs (`test/agents.test.ts`, `test/context.test.ts`, `test/task-manager.test.ts`, `.env.example`, `README.md`, `ARCHITECTURE.md`)**
   - Test `agy` fresh/resume commands, `--` flag-injection safety, `sessionId` regex validation, and `codex exec resume` sandbox retention.
   - Test strict `realpathSync` confinement (nonexistent subpaths under symlinks rejected), `buildAgentEnv` allowlisting, `Host`/missing-`Origin`/cookie verification.
   - Test `maxConcurrentTasks`, timeout + process-group kill, and `pending_approval` immediate-ack flow.
   - Update `README.md`, `.env.example`, and `ARCHITECTURE.md` (keeping `ARCHITECTURE.md` aligned with this doc).

---

## 8. Open Questions

1. **Exact `agy -p --output-format json` payload:** Confirm the exact JSON field names (`conversation_id` vs `session_id`, `result` vs `message`) with one live `agy -p "hello" --output-format json` run before merging Step 1.
2. **Auth friction vs security:** Is opening the terminal-printed `http://localhost:3000/?token=...` URL (once per server start, saved as an `HttpOnly` cookie) acceptable friction for a daily local tool? (Alternative: keep strict `Origin` + `Host` checks without cookie auth, accepting the risk that another local process on the same Mac can talk to `/ws`.)
3. **Idle Live session timeout:** Should we auto-close the Gemini Live WebSocket after 5 minutes of silence to cap Paid Tier token costs?
