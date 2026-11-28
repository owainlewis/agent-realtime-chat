# agent-realtime-chat

A minimal, two-way real-time voice interface that dispatches coding tasks to any CLI coding agent (Claude Code, Codex, Pi) in the background.

Instead of one-way voice dictation or locking voice into a single agent, Gemini Live handles low-latency speech and mid-sentence interruption while coding agents run asynchronously behind a small tool bridge.

## Install

```sh
npm install
```

## Run

Copy `.env.example` to `.env`, add your `GEMINI_API_KEY`, and start the local server:

```sh
cp .env.example .env
npm run dev
```

Open `http://localhost:3000` in Chrome or Arc, click **Start voice**, and talk to dispatch tasks to `claude`, `codex`, or `pi`.

## Test

```sh
npm test
```

## Configuration

| Variable | Default | Purpose |
|---|---|---|
| `GEMINI_API_KEY` | required | Gemini API key from Google AI Studio |
| `GEMINI_LIVE_MODEL` | `gemini-2.5-flash-native-audio-preview-12-2025` | Gemini Live model ID |
| `GEMINI_VOICE_NAME` | `Puck` | Prebuilt Gemini Live voice (`Puck`, `Charon`, `Kore`, `Fenrir`, `Aoede`) |
| `WORKSPACE_DIR` | current working directory | Default directory where coding agents execute |
| `PORT` | `3000` | Local HTTP and WebSocket port |
| `CLAUDE_PERMISSION_MODE` | `acceptEdits` | Permission mode passed to Claude Code |
| `CODEX_SANDBOX_MODE` | `workspace-write` | Sandbox mode passed to Codex CLI |
