# agent-realtime-chat

Your own version-controlled, two-way real-time voice interface (Gemini Live) that loads context and skills from inside this repo, inspects your screen on demand, and dispatches coding tasks to any CLI coding agent (Claude Code, Codex, Pi) in the background.

## Customize it

Clone this repo and make it yours:
- Add markdown files to `context/` (start with `context/profile.md`) to teach the assistant how you work.
- Add skills to `skills/<name>/SKILL.md` (examples included: `code-review`, `bug-fix`).
- Optionally point `REPOS_ROOT`, `ALLOWED_ROOTS`, `SKILLS_DIRS`, or `CONTEXT_DIRS` in `.env` at external folders if you want it to work across multiple local repos.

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

Open `http://localhost:3000` in Chrome or Arc, click **Start voice**, and talk naturally:
- Ask quick questions about files, context, or skills (answered directly via `read_file`, `list_files`, `read_skill`).
- Dispatch coding work to `claude`, `codex`, or `pi` asynchronously while you keep talking.
- Click **Link screen** once to send single screenshots on demand (click **Send snapshot** or say *"look at my screen"*).

## Test

```sh
npm test
```

## Security model

- **Workspace-scoped by default:** Read tools and agent dispatch are restricted to `WORKSPACE_DIR` (resolved through `realpathSync` to block symlink escapes). External repos are only accessible if you explicitly add `REPOS_ROOT` or `ALLOWED_ROOTS` in `.env`.
- **Approval gate enabled by default (`REQUIRE_APPROVAL=true`):** Voice-dispatched tasks pause in `needs approval` until you click **Approve** in the browser UI, protecting against misheard speech or prompt injection. Toggle **Approve before run** off in the header if you want hands-free execution.
- **Secret protection:** `.env`, `.pem`, `.key`, SSH keys, and credential files are blocked from `read_file` and `list_files`. `GEMINI_API_KEY` is stripped from child coding-agent processes.
- **Localhost + Origin check:** Binds to `127.0.0.1` only and rejects cross-origin WebSocket connections to `/ws`.

## Configuration

| Variable | Default | Purpose |
|---|---|---|
| `GEMINI_API_KEY` | required | Gemini API key from Google AI Studio |
| `GEMINI_LIVE_MODEL` | `gemini-2.5-flash-native-audio-preview-12-2025` | Gemini Live model ID |
| `GEMINI_VOICE_NAME` | `Puck` | Prebuilt Gemini Live voice (`Puck`, `Charon`, `Kore`, `Fenrir`, `Aoede`) |
| `REQUIRE_APPROVAL` | `true` | Require clicking Approve in UI before voice-dispatched agents execute |
| `SILENCE_DURATION_MS` | `400` | End-of-speech silence threshold in ms |
| `THINKING_BUDGET` | `0` | Thinking budget on the voice router (`0` minimizes first-audio latency) |
| `WORKSPACE_DIR` | current directory | Primary workspace repo |
| `ALLOWED_ROOTS` | `WORKSPACE_DIR` | Extra comma-separated root paths agents and read tools may access |
| `REPOS_ROOT` | unset | Optional parent directory of multiple git repos to discover by name |
| `SKILLS_DIRS` | `./skills` | Extra comma-separated folders containing `<skill>/SKILL.md` |
| `CONTEXT_DIRS` | `./context` | Extra comma-separated folders containing `*.md` context files |
| `PORT` | `3000` | Local HTTP and WebSocket port |
| `CLAUDE_PERMISSION_MODE` | `acceptEdits` | Permission mode passed to Claude Code |
| `CODEX_SANDBOX_MODE` | `workspace-write` | Sandbox mode passed to Codex CLI |
