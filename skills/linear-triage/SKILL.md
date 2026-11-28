---
name: linear-triage
description: "Triage open Linear issues via MCP, render a prioritized board on the Live Canvas, and pick up a selected issue."
---

# Linear Triage

Use the backend coding agent's configured Linear MCP server to inspect, prioritize, and act on Linear issues.

## Steps
1. List open issues in the requested Linear team or project (Backlog, Todo, In Progress, In Review).
2. Group them into: **In Progress**, **Next Up / Ready**, and **Blocked / Unassigned**.
3. Write a clean, self-contained dark-mode HTML priority board (`#060911` background, `#0f1523` cards, inline CSS/JS, no external CDNs) to `.ui/canvas.html` in your working directory so the user can scan every issue visually while talking.
4. If asked to pick up a specific issue (e.g. `ENG-267`), read the full issue description, inspect the target repository, implement the change with tests, and update `.ui/canvas.html` with the result summary.
5. Return a crisp 2-sentence spoken summary for the voice assistant.
