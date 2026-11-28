# agent-realtime-chat

Minimal two-way real-time voice interface (Gemini Live) that dispatches async coding tasks to Claude Code, Codex, Pi, or any CLI coding agent.

Engineering rules: https://github.com/owainlewis/operations/blob/main/bots/engineering/SOP.md

## Commands

- Install: `npm install`
- Dev server: `npm run dev`
- Lint: `npm run lint`
- Typecheck: `npm run typecheck`
- Test: `npm test`
- Build: `npm run build`

## Gotchas

- Never commit `.env` or API keys. Read `GEMINI_API_KEY` from the environment or `.env` (loaded via Node's native `--env-file` or `src/config.ts`).
- Ensure `~/.local/bin` and `/opt/homebrew/bin` are included in child process `PATH` so `claude`, `codex`, and `pi` resolve when launched from any shell.
- Always flush queued browser `AudioBufferSourceNode` instances on Gemini `interrupted` events so mid-sentence barge-in feels instant.
