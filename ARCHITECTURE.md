# Architecture

## Overview

`agent-realtime-chat` splits real-time voice conversation from slow, multi-step coding execution:

1. **Browser UI (`public/index.html`)** captures 16kHz mono PCM audio using `getUserMedia` with browser acoustic echo cancellation, plays back 24kHz PCM audio from Gemini Live, flushes playback immediately on barge-in interruption, and displays live transcripts plus active coding tasks.
2. **Local Bridge Server (`src/server.ts`)** serves the UI and maintains one WebSocket per browser tab, piping audio frames and task state events.
3. **Gemini Live Session (`src/gemini-live.ts`)** connects to the Gemini Live API over WebSocket with native audio I/O and non-blocking function declarations (`dispatch_agent`, `followup_agent`, `list_tasks`, `get_task_output`, `cancel_task`).
4. **Task Manager (`src/task-manager.ts`)** runs CLI coding agents as async child processes, tracks status and stdout/stderr logs, captures agent session IDs for follow-ups, and notifies the Gemini Live session when tasks finish.
5. **Agent Registry (`src/agents.ts`)** maps agent names (`claude`, `codex`, `pi`, `mock`) to headless CLI invocations and output parsers.

## Data flow

```
Browser Mic (16kHz PCM, echo-cancelled)
  -> WebSocket -> Node Server -> Gemini Live API
Gemini Live API (24kHz PCM + tool calls)
  -> Node Server -> WebSocket -> Browser Speaker (flushed on interrupt)
  -> Non-blocking tool call -> TaskManager -> claude / codex / pi CLI
  -> Completion event -> Gemini Live toolResponse (WHEN_IDLE) -> Spoken summary
```

## Decisions

- **2026-11-28: Browser Web Audio over terminal mic capture.** Browser `getUserMedia` provides hardware/OS acoustic echo cancellation out of the box, preventing Mac speakers from falsely interrupting Gemini Live.
- **2026-11-28: Non-blocking tool dispatch.** Coding agents take seconds to minutes. Running them asynchronously keeps Gemini Live responsive and interruptible while tasks execute in parallel.
- **2026-11-28: Pluggable CLI adapters.** Keeping each agent behind a small `AgentAdapter` interface avoids coupling the voice layer to Claude Code, Codex, or any single vendor.
