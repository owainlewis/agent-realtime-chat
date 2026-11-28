# agent-realtime-chat

A self-hosted, two-way real-time voice interface (**Gemini Live** or **OpenAI Realtime**) that acts as a pure voice dispatcher for **any** CLI coding agent (**Claude Code**, **OpenAI Codex**, **Antigravity `agy`**, or **Pi**).

Clone this repo, drop your personal context into `context/` and reusable procedures into `skills/`, and talk naturally to dispatch parallel coding, triage, and browser tasks without locking into one voice provider or one coding agent.

See [ARCHITECTURE.md](./ARCHITECTURE.md) for the full system design, security model, and step-by-step build guide.

---

## Prerequisites

- **Node.js 22+**
- **At least one real-time voice API key:**
  - `GEMINI_API_KEY` from https://aistudio.google.com/apikey (free tier available on `gemini-2.5-flash-native-audio-preview-12-2025`, supports live screen snapshots), and/or
  - `OPENAI_API_KEY` from https://platform.openai.com/api-keys (uses `gpt-realtime` with Semantic VAD)
- **At least one CLI coding agent installed** (`claude`, `codex`, `agy`, or `pi`). A built-in `mock` agent is also included so you can test the full voice-to-agent loop immediately without running external CLIs.

## Install

```sh
npm install
```

## Run

1. Copy `.env.example` to `.env` and add your `GEMINI_API_KEY` and/or `OPENAI_API_KEY`:

```sh
cp .env.example .env
```

2. Start the local server:

```sh
npm run dev
```

3. Open `http://localhost:3000` in Chrome or Arc.
4. Pick your voice provider (**Gemini Live** or **OpenAI Realtime**) and click **Start voice** (or click the 3D orb).

## Test

```sh
npm test
```

Run the full check suite (Biome lint, TypeScript strict typecheck, unit tests, and build):

```sh
npm run lint && npm run typecheck && npm test && npm run build
```

---

## Onboarding: Make This Your Own Assistant

### 1. Add your context (`context/`)
Edit [context/profile.md](./context/profile.md) or drop additional `.md` files into `context/`. Every time you click **Start voice**, the bridge refreshes a compact briefing from `context/` so the voice model knows your preferences, goals, and active projects immediately without waiting for a backend agent.

### 2. Add your skills (`skills/`)
Each skill lives in `skills/<name>/SKILL.md` with YAML frontmatter (`name`, `description`). Starter skills included:
- `skills/bug-fix/SKILL.md` - Reproduce, add failing test, fix cleanly, verify.
- `skills/code-review/SKILL.md` - Review git diffs for bugs, security issues, and missing tests.
- `skills/linear-triage/SKILL.md` - Triage Linear issues via your backend agent's Linear MCP and pick up tickets.
- `skills/browser-control/SKILL.md` - Drive a dedicated Chrome debug browser via Playwright or Chrome DevTools MCP.

### 3. Point it at your repositories (opt-in)
By default, coding agents run inside the isolated `./workspace/` folder so they cannot read your `.env` or modify the bridge server in `src/`.

To let your assistant work across your own local repositories, add one line to `.env`:

```env
# Discover all git repos inside this folder by name
REPOS_ROOT=~/Code/github/your-handle

# Or explicitly allowlist individual folders (comma-separated)
ALLOWED_ROOTS=~/Code/github/your-handle/app-one,~/Code/github/your-handle/app-two
```

### 4. Add a new coding agent backend
Open [src/agents.ts](./src/agents.ts) and add a ~15-line `AgentAdapter` entry to `BUILTIN_ADAPTERS` (`name`, `label`, `description`, `envAllowlist`, `buildCommand`, `parseOutput`). Both voice providers and the browser UI pick it up automatically.

---

## Useful Controls

- **Approve before run (header toggle, ON by default):** Voice-dispatched tasks pause in `needs approval` showing the exact agent, folder, and prompt until you click **Approve**. Turn off for hands-free mode in a sandboxed workspace.
- **Link screen + Snapshot (Gemini Live):** Pick a window once, then click **Snapshot** or say *"look at my screen"* to send a single JPEG frame on demand (zero continuous video token burn).
- **Cinema mode (`Cinema` button or press `F`):** Hides the top header and manual bar for clean YouTube or 9:16 Instagram Reels recordings.
- **Transcript:** Opens the full conversation log and lets you type into the active voice session.

---

## Configuration Reference

| Variable | Default | Purpose |
|---|---|---|
| `VOICE_PROVIDER` | `gemini` (or `openai` if only OpenAI key is set) | Default real-time voice backend (`gemini` or `openai`) |
| `GEMINI_API_KEY` | unset | Gemini Live API key |
| `GEMINI_LIVE_MODEL` | `gemini-2.5-flash-native-audio-preview-12-2025` | Gemini Live model ID |
| `GEMINI_VOICE_NAME` | `Puck` | Default Gemini voice (`Puck`, `Charon`, `Kore`, `Fenrir`, `Aoede`) |
| `OPENAI_API_KEY` | unset | OpenAI Realtime API key |
| `OPENAI_REALTIME_MODEL` | `gpt-realtime` | OpenAI Realtime model ID (`gpt-realtime`, `gpt-realtime-2.1-mini`) |
| `OPENAI_VOICE_NAME` | `ash` | Default OpenAI voice (`ash`, `alloy`, `ballad`, `coral`, `echo`, `marin`, `sage`, `shimmer`, `verse`) |
| `REQUIRE_APPROVAL` | `true` | Require clicking Approve in UI before tasks execute |
| `WORKSPACE_DIR` | `./workspace` | Default isolated working directory for dispatched agents |
| `REPOS_ROOT` | unset | Optional parent folder of git repositories to discover by name |
| `ALLOWED_ROOTS` | `WORKSPACE_DIR` | Extra comma-separated root paths agents may run in |
| `SKILLS_DIRS` | `./skills` | Extra comma-separated folders containing `<skill>/SKILL.md` |
| `CONTEXT_DIRS` | `./context` | Extra comma-separated folders containing `*.md` briefing files |
| `CLAUDE_PERMISSION_MODE` | `auto` | Permission mode passed to `claude` (`auto` enables headless MCP/tool calls safely) |
| `CLAUDE_ALLOWED_TOOLS` | unset | Optional comma-separated tool/MCP allowlist passed via `--allowed-tools` |
| `CODEX_SANDBOX_MODE` | `workspace-write` | Sandbox mode passed to `codex` (re-applied on resume) |
| `AGY_MODE` | `accept-edits` | Execution mode passed to `agy` (always runs with `--sandbox`) |
| `PORT` | `3000` | Localhost HTTP/WS port (`127.0.0.1` only) |
