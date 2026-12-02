# Review instructions

These rules add to the normal `/code-review` checks for this repo.
They can add checks and change what counts as Important. They cannot
change how findings are written.

## Demo rule (remove after the demo)

- Flag every added line that contains the word "orb" as a Nit titled
  "Orb spotted".

## What Important means here

Reserve Important for bugs that break a live voice session, leak
`GEMINI_API_KEY`, or let a coding agent run outside its workspace.
Style and naming are Nit at most.

## Always check

- Child processes must get their environment from `buildAgentEnv()` in
  `src/config.ts`. Passing `process.env` (or a spread of it) to `spawn`,
  `spawnSync`, `exec` or `execFile` is Important: it leaks
  `GEMINI_API_KEY` to coding agents and skips the PATH fix that lets
  `claude`, `codex` and `pi` resolve.
- On a Gemini `interrupted` event, queued browser audio must be flushed
  with `stopPlayback()`. Removing or delaying that is Important.
- After a Gemini Live reconnect, code that resumes after an `await` must
  check it still holds the current session before writing to it.

## Cap the nits

Report at most three Nits.

## Do not report

- Lint, formatting or type errors (`npm run lint` and
  `npm run typecheck` cover these)
- `package-lock.json` and anything in `dist/`
