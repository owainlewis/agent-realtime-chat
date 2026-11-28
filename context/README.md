# Context

Drop markdown files here to give your voice assistant persistent context about you, your projects, and how you work. Everything in this folder (except `README.md`) is summarized into the voice session at startup and can be read in full via `read_file`.

Because this folder lives inside the repo, you can version control your own Jarvis setup, or keep personal notes gitignored / pointed at an external folder via `CONTEXT_DIRS` in `.env`.

Suggested files:
- `profile.md` - Who you are, your goals, stack preferences, and coding style.
- `projects.md` - Short map of your active repositories and what each one does.
