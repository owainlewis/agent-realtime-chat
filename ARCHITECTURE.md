# Architecture

This document explains how `agent-realtime-chat` works, why it is designed as a pure voice dispatcher, how it connects to real tools like Linear and browsers without bloating the voice model, and how you can build or extend it yourself.

---

## 1. The Core Mental Model: System 1 + System 2

Most voice AI prototypes fail because they ask one model to do two opposite jobs:
- **Real-time speech** requires sub-second latency, mid-sentence interruption, and short natural responses.
- **Real engineering work** (editing multi-file repos, triaging a Linear board, running tests, driving a browser) requires deep reasoning, MCP servers, sandboxes, and 10 seconds to 10 minutes of execution.

`agent-realtime-chat` splits those jobs cleanly into two layers:

- **System 1 (Voice Dispatcher):** Gemini Live or OpenAI Realtime. Fast, interruptible, conversational, holds **zero** filesystem, shell, or editing tools. It reads a tiny startup briefing (`context/`), sees an on-demand screen frame if asked, and dispatches tasks through 6 simple control tools.
- **System 2 (Backend Coding Agents):** Claude Code (`claude`), OpenAI Codex (`codex`), Antigravity (`agy`), or Pi (`pi`). Slow, deep-reasoning, already connected to your MCP servers (Linear, GitHub, Playwright), skills, and sandboxes. Multiple agents run asynchronously in parallel while you keep talking.

```
                          SYSTEM 1: REAL-TIME VOICE
   +-----------------------------------------------------------------------+
   |  Browser UI (public/index.html)                                       |
   |  - Echo-cancelled mic (Web Audio box-filter downsampler: 16k / 24k)   |
   |  - 80ms jitter-buffered speaker + instant barge-in audio flush        |
   |  - Pulsing WebGL2 3D orb + on-demand single-frame screen snapshots    |
   |  - Live Coding Agents window with Approve / Reject / Cancel controls  |
   +-----------------------------------+-----------------------------------+
                                       | Localhost WebSocket (/ws)
                                       | (Host + strict Origin check)
                                       v
   +-----------------------------------------------------------------------+
   |  Node/TypeScript Bridge (src/server.ts)                               |
   |                                                                       |
   |   Pluggable VoiceBridge               Pure 6-Tool Dispatcher          |
   |   - GeminiLiveBridge (16kHz + vision)  - dispatch_agent               |
   |   - OpenAIRealtimeBridge (24kHz)       - followup_agent               |
   |                                        - list_tasks                   |
   |                                        - get_task_output              |
   |                                        - cancel_task                  |
   |                                        - capture_screen               |
   +-----------------------------------+-----------------------------------+
                                       |
                                       | Immediate ack { taskId, status }
                                       | + [TASK_COMPLETED] push on exit
                                       v
                          SYSTEM 2: ASYNC EXECUTION
   +-----------------------------------------------------------------------+
   |  TaskManager (src/task-manager.ts)                                    |
   |  - Human approval gate (REQUIRE_APPROVAL=true by default)             |
   |  - Root confinement (realpathSync against ALLOWED_ROOTS)              |
   |  - Concurrency cap (4), timeout (10m), 64KB stream caps               |
   |  - Detached process groups (-pid kill) + per-agent env allowlists     |
   |  - Structured JSON audit events on stdout                             |
   +--------+------------------+------------------+------------------+-----+
            |                  |                  |                  |
            v                  v                  v                  v
     +------------+     +------------+     +------------+     +------------+
     | Claude Code|     |   Codex    |     |    agy     |     |     Pi     |
     | claude -p  |     | codex exec |     |   agy -p   |     |   pi -p    |
     | --resume   |     | exec resume|     |  --resume  |     |            |
     +-----+------+     +-----+------+     +-----+------+     +------------+
           |                  |                  |
           +------------------+------------------+
                              |
                              v
          Your repos, MCP servers (Linear, GitHub, Chrome DevTools),
          version-controlled context/, and skills/<name>/SKILL.md
```

---

## 2. How Real Workflows Work (Linear Triage, Code, Browser)

A common question is: *"If the voice model has no direct Linear or GitHub tools, how can I have a fluid voice conversation to triage my Linear board?"*

Use the **Briefing + Dispatch** pattern:

1. **Briefing (instant System 1 awareness):** Drop short markdown files into `context/` (for example, `context/profile.md` or a synced `context/linear-snapshot.md`). Every time you click **Start voice**, `WorkspaceContext.refresh()` loads compact excerpts (~2,400 chars max) into the voice model's instructions. Now you can talk back and forth at sub-second speed about your priorities without waiting for a backend agent on every sentence.
2. **Dispatch (deep System 2 action):** Whenever you want live data or real work (*"Pull my latest Linear backlog, summarize what's blocked, and save a snapshot"* or *"Have Codex pick up ENG-42 and Claude review PR 18"*), the voice model dispatches one or more backend agents with the matching skill (`skills/linear-triage/SKILL.md`, `skills/bug-fix/SKILL.md`, `skills/browser-control/SKILL.md`).
3. **Why this beats giving the voice model 50 MCP tools:**
   - **Zero lock-in:** Switch between Gemini Live and OpenAI Realtime without rewiring Linear, GitHub, or browser tools.
   - **Better reasoning:** Deep triage and multi-file edits run on full coding models (`claude`, `codex`, `agy`), not a lightweight audio model.
   - **Faster, cheaper voice:** The live audio session stays tiny, fast, and focused on conversation.

---

## 3. Component Breakdown

| File | Responsibility |
|---|---|
| `public/index.html` | Single-file browser UI: echo-cancelled `getUserMedia`, inline `AudioWorklet` box-filter downsampler (16kHz for Gemini, 24kHz for OpenAI), 80ms jitter-buffered PCM playback with instant barge-in stop, WebGL2 3D pulsing orb, on-demand JPEG screen snapshotter, and live task monitor. |
| `src/server.ts` | Local HTTP + WebSocket bridge bound to `127.0.0.1`. Validates `Host` and strict `Origin` headers, refreshes `WorkspaceContext` on session start, manages screen capture round-trips, and broadcasts approval state. |
| `src/voice-tools.ts` | Provider-agnostic `VoiceBridge` interface, the 6-tool dispatcher schema, system prompt builder (including dynamic phonetic vocabulary hints), untrusted output framing, and tool router. |
| `src/gemini-live.ts` | `@google/genai` Live API WebSocket bridge (16kHz audio in, 24kHz out, native JPEG screen vision). Uses `sendRealtimeInput({ text })` for task completion pushes to avoid interleaving `sendClientContent` with live audio. |
| `src/openai-realtime.ts` | OpenAI Realtime GA WebSocket bridge (`type: "realtime"`, 24kHz PCM in/out, `semantic_vad`, `gpt-4o-mini-transcribe`). |
| `src/agents.ts` | Dynamic `AGENT_REGISTRY` (`claude`, `codex`, `agy`, `pi`, `mock`). Enforces `--` before prompts, regex-validates `sessionId`, re-applies sandbox flags on resume, and declares per-agent `envAllowlist`. |
| `src/task-manager.ts` | Async child process orchestrator with human approval gate, root confinement check, concurrency cap, timeouts, 64KB stream caps, detached process-group termination (`-pid`), and structured JSON audit logs. |
| `src/context.ts` | Scans `context/`, `skills/`, and allowed repos into a compact startup manifest and provides strict `realpathSync`-backed directory resolution. |
| `src/config.ts` | `.env` loader, portable defaults (`WORKSPACE_DIR=./workspace`), and `buildAgentEnv()` allowlist builder. |

---

## 4. Security Model

Voice-to-code bridges introduce specific threats (misheard speech, ambient audio, indirect prompt injection from terminal output or screenshots, cross-site WebSocket hijacking, and secret exfiltration). The architecture enforces six boundaries:

1. **Separated execution workspace:** By default, `WORKSPACE_DIR` is `./workspace`, not the bridge repository root. Dispatched agents cannot read `.env` or modify `src/` (which `tsx watch` hot-reloads). External repositories are strictly opt-in via `REPOS_ROOT` or `ALLOWED_ROOTS`.
2. **Pure dispatcher boundary:** The voice model cannot read files or run shell commands directly. Every action passes through `TaskManager`.
3. **Human approval gate (`REQUIRE_APPROVAL=true` default):** Tasks queue as `pending_approval` with the exact agent, directory, and prompt visible on screen until you click **Approve**. Toggle hands-free mode live in the header when working in a low-risk sandbox.
4. **Symlink-safe root confinement:** Both `WorkspaceContext.resolveRepoDir()` and `TaskManager.dispatch()` verify existing directories through `realpathSync` against `allowedRoots`.
5. **Process, flag, and secret hygiene:**
   - All agents spawn with `shell: false` and `--` before positional prompts (preventing shell and CLI flag injection).
   - `sessionId` values parsed from agent stdout are regex-validated (`/^[A-Za-z0-9_-]{1,128}$/`) before `--resume`.
   - `buildAgentEnv()` passes only minimal POSIX variables plus each adapter's explicit `envAllowlist`, never leaking `GEMINI_API_KEY` or cross-agent secrets.
   - `codex` runs with `-s workspace-write` (re-applied on `exec resume`) and `agy` runs with `--sandbox`.
6. **Localhost & prompt-injection defenses:**
   - Server binds to `127.0.0.1` only, checks `Host` headers (anti-DNS-rebinding), and rejects missing or non-localhost `Origin` headers on `/ws` (anti-CSWSH).
   - Task outputs and completion pushes are wrapped in `<untrusted_agent_output>` tags, and browser task badges render with `textContent` (zero `innerHTML` interpolation).

---

## 5. How to Build This Yourself (Step by Step)

If you are building your own version from scratch, build it in this exact order:

1. **Start with browser audio, not terminal Python audio.** Use `getUserMedia({ audio: { echoCancellation: true } })` in a local web page. Hardware/OS acoustic echo cancellation stops your speakers from triggering false mid-sentence interruptions.
2. **Downsample properly.** Convert 48kHz mic audio to 16kHz (Gemini) or 24kHz (OpenAI) using a box-filter averaging `AudioWorklet` in 100ms chunks. Skipping samples with `Math.floor` aliases consonants and makes technical names (`Claude`, `Codex`, `agy`) mishear.
3. **Buffer speaker playback slightly (80ms) and flush on interrupt.** Schedule incoming 24kHz PCM chunks sequentially on an `AudioContext(24000)`. Keep active `AudioBufferSourceNode` instances in a `Set` and call `.stop()` on all of them the instant an `interrupted` / `speech_started` event arrives.
4. **Add one thin `AgentAdapter` interface.** Wrap each CLI's non-interactive print mode (`claude -p --output-format json`, `codex exec --json`, `agy -p --output-format json --sandbox`) behind `{ buildCommand, parseOutput }` and always pass `--` before user prompts.
5. **Use immediate-ack tool responses + push completions.** Return `{ taskId, status }` immediately from `dispatch_agent` so the voice model stays responsive and knows the task ID while it waits for approval or runs in the background. Push a short completion summary back into the live session when the child process exits.
6. **Version-control your `context/` and `skills/` inside the repo.** That turns a generic voice bridge into *your* personal assistant that any coding agent can execute against.
