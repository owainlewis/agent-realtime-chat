# Workspace

By default, dispatched coding agents (`claude`, `codex`, `agy`, `pi`) execute inside this directory rather than the root of `agent-realtime-chat`.

Keeping execution isolated here prevents a dispatched agent from reading `.env` or modifying the running bridge server in `src/`. To let agents operate on other repositories on your machine, add `REPOS_ROOT` or `ALLOWED_ROOTS` in `.env`.
