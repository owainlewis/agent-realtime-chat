---
name: linear-triage
description: "Triage open Linear issues via MCP, summarize priorities, optionally refresh a snapshot briefing, and pick up a selected issue."
---

# Linear Triage

Use the backend coding agent's configured Linear MCP server to inspect, prioritize, and act on Linear issues.

## Steps
1. List open issues in the requested Linear team or project (Backlog, Todo, In Progress, In Review).
2. Group them into: **Blocked / Needs attention**, **Ready to pick up next**, and **In progress**.
3. If asked to sync a briefing for the voice assistant, write a concise 15-line summary (ID, title, priority, status) to the requested markdown file in `context/`.
4. If asked to pick up a specific issue (e.g. `ENG-42`), read the full issue description, inspect the target repository, create a branch, implement the change with tests, and return a 2-sentence summary for voice readout.
