# Architecture

## Overview

`agent-realtime-chat` splits real-time voice conversation from slow, multi-step coding execution:

1. **Browser UI (`public/index.html`)** captures 16kHz mono PCM audio in 32ms chunks using `getUserMedia` with browser acoustic echo cancellation, plays back 24kHz PCM audio from Gemini Live, flushes playback immediately on barge-in interruption, captures on-demand JPEG screen snapshots, and displays live transcripts plus active coding tasks.
2. **Local Bridge Server (`src/server.ts`)** serves the UI and maintains one WebSocket per browser tab, piping audio frames, on-demand screen snapshots, and task state events.
3. **Workspace Context (`src/context.ts`)** discovers local git repos, `.claude/skills/*/SKILL.md` metadata, and key context files into a compact startup manifest, and exposes scoped read-only tools (`list_files`, `read_file`, `read_skill`) that block sensitive files (`.env`, keys).
4. **Gemini Live Session (`src/gemini-live.ts`)** connects to the Gemini Live API with tuned low-latency VAD (`silenceDurationMs: 300`, `END_SENSITIVITY_HIGH`), zero thinking budget by default, native audio I/O, fast read/screen tools, and non-blocking agent tools (`dispatch_agent`, `followup_agent`).
5. **Task Manager (`src/task-manager.ts`)** runs CLI coding agents as async child processes, tracks status and logs, captures agent session IDs for follow-ups, and notifies Gemini Live when tasks finish.
6. **Agent Registry (`src/agents.ts`)** maps agent names (`claude`, `codex`, `pi`, `mock`) to headless CLI invocations and output parsers.

## Data flow

```
Browser Mic (16kHz PCM, 32ms chunks, echo-cancelled) + On-demand Screen JPEG
  -> WebSocket -> Node Server -> Gemini Live API (tuned VAD)
Gemini Live API (24kHz PCM + tool calls)
  -> Node Server -> WebSocket -> Browser Speaker (flushed on interrupt)
  -> Fast read tools -> WorkspaceContext (repos, files, skills)
  -> On-demand capture_screen -> Browser single JPEG snapshot
  -> Non-blocking dispatch_agent / followup_agent -> TaskManager -> claude / codex / pi CLI
  -> Completion event -> Gemini Live toolResponse (WHEN_IDLE) -> Spoken summary
```

## Decisions

- **2026-11-28: Browser Web Audio over terminal mic capture.** Browser `getUserMedia` provides hardware/OS acoustic echo cancellation out of the box, preventing Mac speakers from falsely interrupting Gemini Live.
- **2026-11-28: Non-blocking tool dispatch.** Coding agents take seconds to minutes. Running them asynchronously keeps Gemini Live responsive and interruptible while tasks execute in parallel.
- **2026-11-28: Compact startup manifest + fast read tools.** Loading only repo names, skill descriptions, and short excerpts into the system instruction keeps voice latency low while letting Gemini read full files or skills on demand in milliseconds.
- **2026-11-28: On-demand screen snapshots instead of continuous video.** Linking a screen once and sending single JPEG frames only when requested gives visual context without burning continuous video tokens.
